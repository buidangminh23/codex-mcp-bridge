use super::*;

fn status_tool(tool: &str) -> bool {
    matches!(
        tool,
        "codex_bridge_status"
            | "claude_bridge_status"
            | "native_relay_status"
            | "antigravity_bridge_status"
            | "agent_bridge_status"
    )
}

impl Supervisor {
    fn early_answer(&mut self, frame: &Frame) -> Result<bool> {
        if self.session.is_some() || self.initializing.is_some() {
            return Ok(false);
        }
        if self.early.is_some() && frame.method.as_deref() == Some("notifications/initialized") {
            return Ok(true);
        }
        let Some(id) = frame.id.as_ref() else { return Ok(false) };
        match frame.method.as_deref() {
            Some("initialize") if self.early.is_none() && self.entries.is_object() => {
                let params = frame.value()?["params"].take();
                let Some(protocol) = params["protocolVersion"].as_str() else { return Ok(false) };
                let Some(mut saved) = self.entries.get_mut(protocol).map(Value::take) else { return Ok(false) };
                if saved["initialize"]["protocolVersion"].as_str() != Some(protocol)
                    || check_tools(&saved["catalog"]).is_err()
                {
                    return Ok(false);
                }
                let initialized = saved["initialize"].take();
                self.output.reply(id, &initialized)?;
                self.catalog.activated(saved["catalog"].take(), false);
                self.early = Some(Session { params, initialized });
                self.entries = Value::Null;
                Ok(true)
            }
            Some("ping") if self.early.is_some() => {
                self.output.reply(id, &json!({}))?;
                Ok(true)
            }
            Some("tools/list") if self.early.is_some() && frame.value()?["params"]["cursor"].is_null() => {
                let catalog = self.catalog.list_current().context("Missing saved tools")?;
                self.output.reply(id, catalog)?;
                Ok(true)
            }
            _ => Ok(false),
        }
    }

    pub(super) fn try_early_queue(&mut self) -> Result<()> {
        for _ in 0..self.queue.len() {
            let frame = self.queue.pop_front().unwrap();
            if self.early_answer(&frame)? {
                self.queued_bytes -= frame.bytes.len();
            } else {
                self.queue.push_back(frame);
            }
        }
        Ok(())
    }

    pub(super) fn resume_queue(&mut self) -> Result<()> {
        self.switching = false;
        while !self.stopping {
            let Some(frame) = self.queue.pop_front() else { break };
            self.queued_bytes -= frame.bytes.len();
            self.dispatch(frame)?;
        }
        Ok(())
    }

    fn cancel(&mut self, frame: Frame) -> Result<()> {
        let mut message = frame.value()?;
        let Some(id) = message["params"].get("requestId") else { return Ok(()) };
        if let Some(internal) = self.client_ids.get(id).cloned() {
            if let Some(pending) = self.requests.get(&internal) {
                message["params"]["requestId"] = Value::String(internal.clone());
                if self.write_value(pending.worker, &message).is_err() {
                    let compact =
                        json!({"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":internal}});
                    if self.write_value(pending.worker, &compact).is_err() {
                        log!("[bridge-supervisor] worker could not accept the cancellation; retaining the active request");
                        return Ok(());
                    }
                }
                self.finish_request(&internal);
            }
        } else if let Some(index) = self.queue.iter().position(|item| item.id.as_ref() == Some(id)) {
            let cancelled = self.queue.remove(index).unwrap();
            self.queued_bytes -= cancelled.bytes.len();
            self.output.send(
                &json!({"jsonrpc":"2.0","id":id,"error":{"code":-32800,"message":"Request cancelled before dispatch"}}),
            )?;
        }
        Ok(())
    }

    fn reject(&self, frame: &Frame, code: &str, message: &str, delivery: Delivery) -> Result<()> {
        if let Some(id) = &frame.id {
            self.output.send(&self.info.error(id, code, frame.operation(), message, delivery))?;
        }
        Ok(())
    }

    pub(super) fn dispatch(&mut self, mut frame: Frame) -> Result<()> {
        if self.stopping {
            return Ok(());
        }
        let Some(method) = frame.method.as_deref() else {
            if let Some(public) = frame.id.take() {
                if let Some((key, id)) = self.reverse.get(&public) {
                    let child = &self.worker(*key)?.child;
                    if let Err(error) = frame.replace_id(id).and_then(|line| child.send(line)) {
                        let failure =
                            json!({"jsonrpc":"2.0","id":id,"error":{"code":-32000,"message":error.to_string()}});
                        if self.write_value(*key, &failure).is_err() {
                            log!("[bridge-supervisor] worker could not accept a client response");
                            return Ok(());
                        }
                    }
                    self.reverse.remove(&public);
                }
            }
            return Ok(());
        };
        if method == "notifications/cancelled" {
            return self.cancel(frame);
        }
        if let Some(reason) = &self.failure {
            let detail =
                if self.can_recover() { "; bridge worker recovery is pending, this request was not sent" } else { "" };
            return self.reject(&frame, "MCP_WORKER_UNAVAILABLE", &format!("{reason}{detail}"), Delivery::NotSent);
        }
        if let Some(id) = &frame.id {
            if self.client_ids.contains_key(id)
                || self.initializing.as_ref() == Some(id)
                || self.queue.iter().any(|q| q.id.as_ref() == Some(id))
            {
                return self.reject(
                    &frame,
                    "MCP_DUPLICATE_REQUEST",
                    "Duplicate active JSON-RPC request ID",
                    Delivery::Unknown,
                );
            }
        }
        if self.switching || self.active.is_none() {
            if self.early_answer(&frame)? {
                return Ok(());
            }
            if self.queue.len() >= QUEUE_LIMIT || self.queued_bytes + frame.bytes.len() > FRAME_LIMIT {
                return self.reject(
                    &frame,
                    "MCP_QUEUE_FULL",
                    "Reload request queue is full; no operation was dispatched",
                    Delivery::NotSent,
                );
            }
            self.queued_bytes += frame.bytes.len();
            self.queue.push_back(frame);
            return Ok(());
        }
        let key = self.active.context("Missing active worker")?;
        if method == "initialize" {
            if self.session.is_some() || frame.id.is_none() {
                return self.reject(
                    &frame,
                    "MCP_DUPLICATE_REQUEST",
                    "The MCP connection is already initialized",
                    Delivery::NotSent,
                );
            }
            self.initializing.clone_from(&frame.id);
            self.switching = true;
            let result = self.initialize(key, frame.value()?["params"].take(), frame.id.clone());
            self.initializing = None;
            if let Err(error) = result {
                if !self.stopping {
                    log!("[bridge-supervisor] initialization failed: {error}");
                    self.failure = Some("MCP initialization failed; reconnect MCP".to_owned());
                    self.reject(&frame, "MCP_RESPONSE_FAILED", "MCP initialization failed", Delivery::NotSent)?;
                }
            }
            return self.resume_queue();
        }
        if let Some(id) = frame.id.take() {
            let request = Request { worker: key, id, method: frame.method.take().unwrap(), tool: frame.tool.take() };
            let metadata = request.bytes();
            let operation = request.tool.as_deref().unwrap_or(&request.method);
            if self.requests.len() >= QUEUE_LIMIT || self.request_bytes + metadata > FRAME_LIMIT {
                return self.output.send(&self.info.error(
                    &request.id,
                    "MCP_QUEUE_FULL",
                    operation,
                    "Too many active requests; no operation was dispatched",
                    Delivery::NotSent,
                ));
            }
            let internal = format!("client:{}", self.next());
            let Ok(line) = frame.replace_id(&internal) else {
                return self.output.send(&self.info.error(
                    &request.id,
                    "MCP_FRAME_TOO_LARGE",
                    operation,
                    "The rewritten request would exceed the MCP frame limit; no operation was dispatched",
                    Delivery::NotSent,
                ));
            };
            if self.worker(key)?.child.send_client(line, true).is_err() {
                self.output.send(&self.info.error(
                    &request.id,
                    "MCP_QUEUE_FULL",
                    operation,
                    "Worker write queue is full or closed; no operation was dispatched",
                    Delivery::NotSent,
                ))?;
                return Ok(());
            }
            self.request_bytes += metadata;
            self.client_ids.insert(request.id.clone(), internal.clone());
            self.requests.insert(internal, request);
        } else if self.worker(key)?.child.send_client(frame.line(), false).is_err() {
            log!("[bridge-supervisor] worker notification queue is full or closed");
        }
        Ok(())
    }

    pub(super) fn forward(&mut self, key: Key, mut frame: Frame) -> Result<()> {
        if frame.method.as_deref() == Some("notifications/cancelled") && frame.id.is_none() {
            let mut message = frame.value()?;
            let Some(original) = message["params"].get("requestId") else { return Ok(()) };
            let matched = self.reverse.iter().find(|(_, (worker, id))| *worker == key && id == original);
            if let Some(public) = matched.map(|(public, _)| public.clone()) {
                self.reverse.remove(&public);
                message["params"]["requestId"] = public;
                self.output.send(&message)?;
            }
            return Ok(());
        }
        if frame.method.is_some() {
            if let Some(original) = frame.id.take() {
                let pending = self.reverse.values().filter_map(|(_, id)| id.as_str()).map(str::len).sum::<usize>();
                if self.reverse.len() >= QUEUE_LIMIT || pending + original.as_str().map_or(0, str::len) > FRAME_LIMIT {
                    self.write_value(key, &json!({"jsonrpc":"2.0","id":original,"error":{"code":-32000,"message":"Too many active client requests"}}))?;
                    return Ok(());
                }
                let id = Value::String(format!("bridge-server:{}", self.next()));
                let Ok(line) = frame.replace_id(&id) else {
                    return self.write_value(key, &json!({"jsonrpc":"2.0","id":original,"error":{"code":-32000,"message":"Rewritten MCP frame too large"}}));
                };
                self.output.line(line)?;
                self.reverse.insert(id, (key, original));
            } else if self.active == Some(key) {
                self.output.line(frame.line())?;
            }
            return Ok(());
        }
        let Some(internal) = frame.id.as_ref().and_then(Value::as_str) else { return Ok(()) };
        if !self.requests.get(internal).is_some_and(|req| req.worker == key) {
            return Ok(());
        }
        let request = self.finish_request(internal).unwrap();
        if request.method == "tools/list"
            && (self.catalog.needs_listing() || (!self.saved && self.reloads == 0 && self.recoveries == 0))
        {
            let mut message = frame.value()?;
            if message["result"]["tools"].is_array() {
                let catalog = message["result"].take();
                if self.active == Some(key) {
                    self.save_handshake(key, &catalog);
                }
                self.catalog.listed(catalog);
            }
        } else if request.tool.as_deref().is_some_and(status_tool) {
            let mut message = frame.value()?;
            if message["result"].is_object() {
                self.attach_status(key, &mut message["result"])?;
            }
            message["id"] = request.id;
            return self.output.send(&message);
        }
        if let Ok(line) = frame.replace_id(&request.id) {
            return self.output.line(line);
        }
        self.output.send(&self.info.error(
            &request.id,
            "MCP_FRAME_TOO_LARGE",
            request.tool.as_deref().unwrap_or(&request.method),
            "The rewritten worker reply exceeds the MCP frame limit; the operation was not retried",
            Delivery::Unknown,
        ))
    }

    fn attach_status(&self, key: Key, result: &mut Value) -> Result<()> {
        let worker = self.worker(key)?;
        let source = &worker.release.source;
        let available = self.observed.as_ref().unwrap_or(source);
        let state = if self.failure.is_some() {
            if self.can_recover() {
                "recovering"
            } else {
                "failed"
            }
        } else if self.switching {
            "reloading"
        } else if self.reason.is_some() {
            "deferred"
        } else {
            "current"
        };
        let reason = self.failure.as_ref().or(self.reason.as_ref());
        let (catalog, summary) = self.catalog.state();
        let pid = std::process::id();
        let child = worker.child.pid();
        if result["structuredContent"].is_object() {
            result["structuredContent"]["autoReload"] = json!({
                "enabled":true,"engine":"rust","supervisorPid":pid,"workerPid":child,
                "revision":source.revision,"availableRevision":available.revision,
                "routingConfiguration":source.routing, "availableRoutingConfiguration":available.routing, "pending":source!=available,
                "state":state, "reason":reason,"reloads":self.reloads,"recoveries":self.recoveries,"recoveryAttempts":self.attempts,
                "clientToolList":catalog
            });
        }
        let detail = reason.map_or_else(String::new, |s| format!("\nreload detail: {s}"));
        let text = format!("automatic reload: {state}\nsupervisor pid: {pid}\nworker pid: {child}\nreload count: {}\nrecovery count: {}{detail}{summary}",self.reloads,self.recoveries);
        if result["content"].is_null() {
            result["content"] = json!([]);
        }
        if let Some(content) = result["content"].as_array_mut() {
            content.push(json!({"type":"text","text":text}));
        }
        Ok(())
    }
}
