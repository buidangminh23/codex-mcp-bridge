use super::*;

enum Wait {
    Prepare,
    Lease,
    Control(u64),
    Rpc(Value),
}

impl Supervisor {
    fn await_result(&mut self, source: Source, target: Wait, timeout: Duration, operation: &str) -> Result<Value> {
        let deadline = Instant::now() + timeout;
        while let Some(event) = self.receive(deadline)? {
            match event {
                Event::Control(owner, mut packet) if owner == source => {
                    if let Some(error) = packet.get("error").and_then(Value::as_str) {
                        if matches!(target, Wait::Prepare) {
                            bail!("{error}");
                        }
                    }
                    match &target {
                        Wait::Prepare if packet["prepared"].is_object() => return Ok(packet["prepared"].take()),
                        Wait::Prepare
                            if packet["entries"].is_object() && self.active.is_none() && self.session.is_none() =>
                        {
                            self.entries = packet["entries"].take();
                            self.try_early_queue()?;
                        }
                        Wait::Lease if packet["type"] == "bridge:leased" => return Ok(Value::Null),
                        Wait::Control(id) if packet["type"] == "bridge:control-result" && packet["id"] == *id => {
                            if let Some(error) = packet["error"].as_str() {
                                bail!("{error}");
                            }
                            return Ok(packet["result"].take());
                        }
                        _ => (),
                    }
                }
                Event::Frame(owner, frame)
                    if owner == source
                        && frame.method.is_none()
                        && matches!(&target,Wait::Rpc(id) if frame.id.as_ref() == Some(id)) =>
                {
                    let mut response = frame.value()?;
                    if !response["error"].is_null() {
                        bail!("{}", response["error"]["message"].as_str().unwrap_or("Worker RPC failed"));
                    }
                    ensure!(response.get("result").is_some(), "Missing worker RPC result");
                    return Ok(response["result"].take());
                }
                Event::Closed(owner, reason)
                    if owner == source || matches!(owner, Source::Worker(key) if self.active == Some(key)) =>
                {
                    if let Source::Worker(key) = owner {
                        self.exited(key, reason)?;
                    }
                    bail!("Bridge worker exited during {operation}");
                }
                other => self.handle(other)?,
            }
        }
        bail!("Worker {operation} timed out")
    }

    pub(super) fn spawn_worker(&mut self, initial: bool, expected: Option<&Revision>) -> Result<Key> {
        let start = Instant::now();
        let key = self.next();
        let helper = self.launch.prepare(key, initial, expected.map_or("", |v| &v.revision), self.tx.clone())?;
        let result = (|| {
            let message = self.await_result(
                Source::Prepare(key),
                Wait::Prepare,
                Duration::from_secs(300),
                "runtime preparation",
            )?;
            let release: Release = serde_json::from_value(message)?;
            if let Some(old) = expected {
                ensure!(old == &release.source, "The installation or routing configuration changed during preparation");
            }
            log!(
                "[bridge-supervisor] prepared {} runtime in {} ms ({})",
                self.launch.entry,
                start.elapsed().as_millis(),
                release.copy
            );
            let child = release.start(key, &self.launch.entry, self.tx.clone())?;
            self.workers.insert(key, Worker { child, release });
            self.await_result(Source::Worker(key), Wait::Lease, STARTUP_TIMEOUT, "runtime startup")?;
            Ok(key)
        })();
        let abandoned = self.stopping || (expected.is_some() && self.active.is_none());
        self.retiring.push(helper.retire(if abandoned { RETIRE_TICK } else { RETIRE }));
        if result.is_err() {
            self.retire(key, RETIRE);
        }
        result
    }

    pub(super) fn set_active(&mut self, key: Key) -> Result<()> {
        let release = &self.workers.get(&key).context("Replacement exited before activation")?.release;
        self.launch.node.clone_from(&release.node);
        self.launch.pipe.clone_from(&release.pipe);
        self.launch.root = PathBuf::from(release.context["installRoot"].as_str().context("Missing installation root")?);
        let snapshot = PathBuf::from(release.context["directory"].as_str().context("Missing prepared directory")?);
        let helper = snapshot.join("src").join("supervisor-prepare.mjs");
        if helper.symlink_metadata().is_ok_and(|info| info.is_file()) {
            self.launch.script = helper.with_file_name("mcp-supervisor.mjs");
        }
        self.active = Some(key);
        self.info = RuntimeInfo { version: release.version.clone(), node_version: release.node_version.clone() };
        self.observed = Some(release.source.clone());
        self.marker = marker(release);
        self.failure = None;
        self.reason = None;
        self.active_since = Instant::now();
        self.check_at = self.active_since + self.schedule.poll;
        self.inspect_at = self.active_since + self.schedule.inspect;
        self.retry_at = self.active_since;
        self.prune_at = Some(self.active_since + self.schedule.prune);
        Ok(())
    }

    pub(super) fn write_value(&self, key: Key, value: &Value) -> Result<()> {
        self.worker(key)?.child.send(encode(value, false)?)
    }

    pub(super) fn notify_control(&self, key: Key, action: &str, data: Value) -> Result<()> {
        self.send_control(key, action, data, 0)
    }

    fn send_control(&self, key: Key, action: &str, data: Value, id: u64) -> Result<()> {
        let mut value = json!({"type":"bridge:control","id":id,"action":action});
        if !data.is_null() {
            value["data"] = data;
        }
        self.worker(key)?.child.send(encode(&value, true)?)
    }

    pub(super) fn control(&mut self, key: Key, action: &str, data: Value, timeout: Duration) -> Result<Value> {
        let id = self.next();
        self.send_control(key, action, data, id)?;
        self.await_result(Source::Worker(key), Wait::Control(id), timeout, action)
    }

    pub(super) fn rpc(&mut self, key: Key, method: &str, params: &Value, timeout: Duration) -> Result<Value> {
        let id = Value::String(format!("supervisor:{}", self.next()));
        self.write_value(key, &json!({"jsonrpc":"2.0","method":method,"params":params,"id":id}))?;
        self.await_result(Source::Worker(key), Wait::Rpc(id), timeout, method)
    }

    pub(super) fn start_catalog(&mut self, key: Key, timeout: Duration) -> Result<Value> {
        self.write_value(key, &json!({"jsonrpc":"2.0","method":"notifications/initialized"}))?;
        let catalog = self.rpc(key, "tools/list", &json!({}), timeout)?;
        check_tools(&catalog)?;
        Ok(catalog)
    }

    pub(super) fn save_handshake(&mut self, key: Key, catalog: &Value) {
        if self.saved || self.reloads != 0 || self.recoveries != 0 || check_tools(catalog).is_err() {
            return;
        }
        if let Some(session) = &self.session {
            let data = json!({"protocolVersion":session.params["protocolVersion"],"initialize":session.initialized,"catalog":catalog});
            self.saved = self.notify_control(key, "saveHandshake", data).is_ok();
        }
    }

    pub(super) fn initialize(&mut self, key: Key, params: Value, client_id: Option<Value>) -> Result<()> {
        let initialized = self.rpc(key, "initialize", &params, STARTUP_TIMEOUT)?;
        ensure!(
            initialized["protocolVersion"].is_string() && initialized["capabilities"].is_object(),
            "Invalid MCP initialization result"
        );
        let mut changed = false;
        let catalog = if let Some(expected) = &self.early {
            compatible(&initialized, &expected.initialized)?;
            let tools = self.start_catalog(key, STARTUP_TIMEOUT)?;
            changed = self.catalog.current() != Some(&tools);
            check_change(&initialized, changed)?;
            self.saved = !changed;
            Some(tools)
        } else if self.recoverable {
            let tools = self.rpc(key, "tools/list", &json!({}), STARTUP_TIMEOUT)?;
            check_tools(&tools)?;
            Some(tools)
        } else {
            None
        };
        self.control(key, "activate", Value::Null, STARTUP_TIMEOUT)?;
        ensure!(!self.stopping && self.workers.contains_key(&key), "Worker stopped during activation");
        self.session = Some(Session { params, initialized });
        if let Some(catalog) = catalog {
            if self.early.is_some() {
                self.save_handshake(key, &catalog);
            }
            self.catalog.activated(catalog, changed);
        }
        self.early = None;
        if let Some(id) = client_id {
            self.output.reply(&id, &self.session.as_ref().unwrap().initialized)?;
        }
        if changed {
            self.list_changed()?;
        }
        Ok(())
    }

    pub(super) fn list_changed(&self) -> Result<()> {
        self.output.send(&json!({"jsonrpc":"2.0","method":"notifications/tools/list_changed"}))
    }
}

use std::path::PathBuf;
