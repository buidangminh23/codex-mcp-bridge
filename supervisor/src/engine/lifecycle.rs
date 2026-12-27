use super::*;

impl Supervisor {
    fn recovery_delay(&self) -> Duration {
        (self.schedule.recover * (1 << self.attempts.min(MAX_RECOVERY))).min(Duration::from_secs(30))
    }

    fn schedule_recovery(&mut self, mut message: String) {
        if self.can_recover() {
            self.retry_at = Instant::now() + self.recovery_delay();
            self.check_at = self.retry_at;
        } else if self.attempts >= MAX_RECOVERY {
            message.push_str("; recovery limit reached, reconnect MCP");
        }
        log!("[bridge-supervisor] {message}");
        self.failure = Some(message);
    }

    pub(super) fn exited(&mut self, key: Key, error: String) -> Result<()> {
        if !self.workers.contains_key(&key) {
            return Ok(());
        }
        let ids: Vec<_> = self.requests.iter().filter(|(_, req)| req.worker == key).map(|(id, _)| id.clone()).collect();
        for id in ids {
            if let Some(request) = self.finish_request(&id) {
                let read = request.method != "tools/call"
                    || request.tool.as_deref().is_some_and(|tool| self.catalog.read_only(tool));
                let (message, state) = if read {
                    (
                        "Bridge worker exited. This request only reads and sent nothing. Call it again.",
                        Delivery::ReadOnly,
                    )
                } else {
                    ("Bridge worker exited. The operation may already have been dispatched; it was not retried. Retain the original task and receipts.", Delivery::Unknown)
                };
                self.output.send(&self.info.error(
                    &request.id,
                    "MCP_WORKER_EXITED",
                    request.tool.as_deref().unwrap_or(&request.method),
                    message,
                    state,
                ))?;
            }
        }
        self.retire(key, RETIRE);
        if self.active == Some(key) && !self.stopping {
            self.active = None;
            if self.active_since.elapsed() >= MINUTE {
                self.attempts = 0;
            }
            log!("[bridge-supervisor] worker output closed: {error}");
            self.schedule_recovery(
                "Bridge worker exited; automatic replay is disabled because delivery state may be unknown".to_owned(),
            );
        }
        Ok(())
    }

    fn replacement(&mut self, key: Key) -> Result<Value> {
        let params = self.session.as_ref().context("No active MCP session")?.params.clone();
        let initialized = self.rpc(key, "initialize", &params, RPC_TIMEOUT)?;
        compatible(&initialized, &self.session.as_ref().context("No active MCP session")?.initialized)?;
        self.start_catalog(key, RPC_TIMEOUT)
    }

    fn recover(&mut self) -> Result<()> {
        if !self.can_recover() {
            return Ok(());
        }
        let now = Instant::now();
        if now < self.retry_at || !self.retiring.is_empty() {
            self.check_at = self.retry_at.max(now + RETIRE_TICK);
            return Ok(());
        }
        self.attempts += 1;
        self.switching = true;
        let mut candidate = None;
        let recovered = (|| -> Result<bool> {
            let key = self.spawn_worker(false, None)?;
            candidate = Some(key);
            let catalog = self.replacement(key)?;
            let changed = self.catalog.current() != Some(&catalog);
            check_change(&self.session.as_ref().context("Missing initialization result")?.initialized, changed)?;
            self.control(key, "activate", Value::Null, RPC_TIMEOUT)?;
            self.set_active(key)?;
            self.catalog.activated(catalog, changed);
            self.recoveries += 1;
            Ok(changed)
        })();
        self.switching = false;
        match recovered {
            Ok(changed) => {
                if changed {
                    self.list_changed()?;
                }
                log!(
                    "[bridge-supervisor] recovered {} worker after exit; recovery {}, no requests replayed",
                    self.launch.entry,
                    self.recoveries
                );
            }
            Err(e) => {
                if let Some(key) = candidate {
                    self.retire(key, RETIRE);
                }
                if !self.stopping {
                    log!("[bridge-supervisor] replacement refused: {e}");
                    self.schedule_recovery("Bridge worker recovery failed; no requests were replayed".to_owned());
                }
            }
        }
        Ok(())
    }

    fn observe(&mut self, key: Key) -> Result<Revision> {
        Ok(serde_json::from_value(self.control(key, "observe", Value::Null, RPC_TIMEOUT)?)?)
    }

    fn replace(&mut self, previous: Key, observed: &Revision) -> Result<()> {
        let mut candidate = None;
        let mut quiesced = false;
        let replaced = (|| -> Result<bool> {
            let state = self.control(previous, "inspect", Value::Null, RPC_TIMEOUT)?;
            if state["reloadable"] != true {
                self.reason =
                    Some(state["reason"].as_str().unwrap_or("Pending deliveries prevent a safe reload").to_owned());
                self.retry_at = Instant::now() + (self.schedule.poll * 5).min(Duration::from_secs(5));
                return Ok(false);
            }
            self.reason = Some("Preparing the updated runtime".to_owned());
            let key = self.spawn_worker(false, Some(observed))?;
            candidate = Some(key);
            ensure!(self.active == Some(previous), "Original worker exited during preparation");
            let catalog = self.replacement(key)?;
            let old_catalog = self.rpc(previous, "tools/list", &json!({}), RPC_TIMEOUT)?;
            let changed = old_catalog != catalog;
            check_change(&self.session.as_ref().context("Missing initialization result")?.initialized, changed)?;
            ensure!(
                self.observe(previous)? == *observed,
                "The installation or routing configuration changed before activation"
            );
            if !self.requests.is_empty() || !self.reverse.is_empty() {
                self.reason = Some("A request is still running; its worker is retained".to_owned());
                self.retry_at = Instant::now() + self.schedule.poll;
                self.retire(key, RETIRE);
                return Ok(false);
            }
            self.switching = true;
            quiesced = true;
            let mut exported = self.control(previous, "quiesce", Value::Null, RPC_TIMEOUT)?;
            self.control(key, "restore", exported["state"].take(), RPC_TIMEOUT)?;
            self.control(key, "activate", Value::Null, RPC_TIMEOUT)?;
            ensure!(self.active == Some(previous), "Original worker exited during activation");
            self.set_active(key)?;
            self.catalog.activated(catalog, changed);
            self.reloads += 1;
            self.retire(previous, RETIRE);
            log!(
                "[bridge-supervisor] activated {} revision {:.12}; client connection retained",
                self.launch.entry,
                observed.revision
            );
            Ok(changed)
        })();
        match replaced {
            Ok(true) => self.list_changed()?,
            Ok(false) => (),
            Err(error) => {
                self.reason = Some(format!("Update deferred: {error}"));
                if self.failure.is_none() {
                    self.retry_at = Instant::now() + self.schedule.poll.max(Duration::from_secs(5));
                }
                if let Some(key) = candidate {
                    self.retire(key, RETIRE);
                    if quiesced {
                        self.wait_for_retirement()?;
                    }
                }
                if !self.stopping && quiesced && self.active == Some(previous) {
                    if let Err(reason) = self.control(previous, "resume", Value::Null, RPC_TIMEOUT) {
                        log!("[bridge-supervisor] previous runtime could not resume: {reason}");
                        self.failure = Some("Previous runtime could not resume; reconnect MCP".to_owned());
                        self.attempts = MAX_RECOVERY;
                    }
                }
                log!("[bridge-supervisor] update deferred: {error}");
            }
        }
        Ok(())
    }

    fn wait_for_retirement(&mut self) -> Result<()> {
        while !self.retiring.is_empty() && !self.stopping {
            self.reap()?;
            if let Ok(event) = self.rx.recv_timeout(Duration::from_millis(15)) {
                self.handle(event)?;
            }
        }
        Ok(())
    }

    pub(super) fn check(&mut self) -> Result<()> {
        if self.failure.is_some() {
            return self.recover();
        }
        let Some(key) = self.active else { return Ok(()) };
        let worker = self.worker(key)?;
        let installed = marker(&worker.release);
        let now = Instant::now();
        if self.marker == installed {
            let current = self.observed.as_ref() == Some(&worker.release.source) && self.reason.is_none();
            if current && now < self.inspect_at || now < self.retry_at {
                return Ok(());
            }
            if !current && (!self.requests.is_empty() || !self.reverse.is_empty()) && now < self.inspect_at {
                self.reason = Some("A request is still running; its worker is retained".to_owned());
                return Ok(());
            }
        }
        self.marker = installed;
        self.inspect_at = now + self.schedule.inspect;
        let latest = match self.observe(key) {
            Ok(v) => v,
            Err(error) => {
                self.reason = Some(format!("Installation is not ready: {error}"));
                return Ok(());
            }
        };
        if self.observed.as_ref() != Some(&latest) {
            self.observed = Some(latest.clone());
            self.observed_at = Instant::now();
            self.retry_at = now;
        }
        if self.worker(key)?.release.source == latest {
            self.reason = None;
            return Ok(());
        }
        if self.observed_at.elapsed() < self.schedule.settle || Instant::now() < self.retry_at {
            self.reason.get_or_insert_with(|| "Waiting for a complete, stable installation".to_owned());
            return Ok(());
        }
        if !self.requests.is_empty() || !self.reverse.is_empty() {
            self.reason = Some("A request is still running; its worker is retained".to_owned());
            return Ok(());
        }
        self.switching = self.worker(key)?.release.source.routing != latest.routing;
        self.replace(key, &latest)?;
        self.resume_queue()
    }
}
