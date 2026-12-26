mod exchange;
mod lifecycle;
mod routing;

use crate::catalog::{check_change, check_tools, compatible, Catalog};
use crate::diagnostic::{Delivery, RuntimeInfo};
use crate::process::{self, Bus, Event, Key, Launch, Process, Release, Retired, Revision, Source};
use crate::wire::{encode, Frame, FRAME_LIMIT, QUEUE_LIMIT};
use anyhow::{bail, ensure, Context, Result};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::env;
use std::fs;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{sync_channel, Receiver, RecvTimeoutError};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

const RPC_TIMEOUT: Duration = Duration::from_secs(15);
const STARTUP_TIMEOUT: Duration = Duration::from_secs(120);
const RETIRE: Duration = Duration::from_secs(6);
const RETIRE_TICK: Duration = Duration::from_millis(40);
const CLIENT_DRAIN: Duration = Duration::from_secs(41);
const MAX_RECOVERY: u32 = 5;
const MINUTE: Duration = Duration::from_secs(60);

struct Schedule {
    poll: Duration,
    inspect: Duration,
    settle: Duration,
    prune: Duration,
    recover: Duration,
}

fn interval(name: &str, default: u64) -> Duration {
    let value = env::var(name).ok().and_then(|v| v.trim().parse::<f64>().ok()).filter(|n| n.is_finite() && *n > 0.0);
    Duration::from_millis(value.unwrap_or(default as f64).clamp(100., i32::MAX as f64) as u64)
}

impl Schedule {
    fn new() -> Self {
        let poll = interval("CODEX_BRIDGE_RELOAD_POLL_MS", 1000);
        let inspect =
            if env::var_os("CODEX_BRIDGE_RELOAD_POLL_MS").is_some() { poll.as_millis() as u64 } else { 30000 };
        Self {
            poll,
            inspect: interval("CODEX_BRIDGE_RELOAD_INSPECT_MS", inspect).max(poll),
            settle: interval("CODEX_BRIDGE_RELOAD_SETTLE_MS", 1500),
            prune: interval("CODEX_BRIDGE_RUNTIME_PRUNE_DELAY_MS", 60000),
            recover: interval("CODEX_BRIDGE_RECOVERY_DELAY_MS", 1000).min(Duration::from_secs(30)),
        }
    }
}

struct Worker {
    child: Process,
    release: Release,
}

struct Request {
    worker: Key,
    id: Value,
    method: String,
    tool: Option<String>,
}

impl Request {
    fn bytes(&self) -> usize {
        self.id.as_str().map_or(0, str::len) * 2 + self.method.len() + self.tool.as_deref().map_or(0, str::len)
    }
}

struct Session {
    params: Value,
    initialized: Value,
}

type Marker = Vec<Option<(u64, SystemTime, Option<SystemTime>)>>;

fn marker(release: &Release) -> Marker {
    release
        .watched
        .iter()
        .map(|file| {
            let info = fs::metadata(file).ok()?;
            Some((info.len(), info.modified().ok()?, info.created().ok()))
        })
        .collect()
}

struct Supervisor {
    launch: Launch,
    output: process::ClientOutput,
    schedule: Schedule,
    tx: Bus,
    rx: Receiver<Event>,
    interrupt: Arc<AtomicBool>,
    stopping: bool,
    serial: u64,
    workers: HashMap<Key, Worker>,
    retiring: Vec<Retired>,
    active: Option<Key>,
    switching: bool,
    failure: Option<String>,
    reason: Option<String>,
    observed: Option<Revision>,
    marker: Marker,
    observed_at: Instant,
    retry_at: Instant,
    inspect_at: Instant,
    check_at: Instant,
    active_since: Instant,
    prune_at: Option<Instant>,
    reloads: u64,
    recoveries: u64,
    attempts: u32,
    recoverable: bool,
    session: Option<Session>,
    initializing: Option<Value>,
    catalog: Catalog,
    info: RuntimeInfo,
    entries: Value,
    early: Option<Session>,
    saved: bool,
    queue: VecDeque<Frame>,
    queued_bytes: usize,
    request_bytes: usize,
    requests: HashMap<String, Request>,
    client_ids: HashMap<Value, String>,
    reverse: HashMap<Value, (Key, Value)>,
}

impl Supervisor {
    fn new(launch: Launch) -> Result<Self> {
        #[cfg(unix)]
        process::blocking_stdio()?;
        let (tx, rx) = sync_channel(4);
        let interrupt = Arc::new(AtomicBool::new(false));
        #[cfg(unix)]
        {
            use signal_hook::consts::{SIGHUP, SIGINT, SIGTERM};
            for signal in [SIGHUP, SIGTERM, SIGINT] {
                signal_hook::flag::register(signal, interrupt.clone())?;
            }
        }
        let recoverable = matches!(
            launch.entry.as_str(),
            "native-relay-companion.mjs" | "antigravity-bridge.mjs" | "antigravity-outbound-bridge.mjs"
        );
        let now = Instant::now();
        Ok(Self {
            launch,
            output: process::ClientOutput::start(tx.clone())?,
            schedule: Schedule::new(),
            tx,
            rx,
            interrupt,
            stopping: false,
            serial: 0,
            workers: HashMap::new(),
            retiring: vec![],
            active: None,
            switching: true,
            failure: None,
            reason: None,
            observed: None,
            marker: vec![],
            observed_at: now,
            retry_at: now,
            inspect_at: now,
            check_at: now,
            active_since: now,
            prune_at: None,
            reloads: 0,
            recoveries: 0,
            attempts: 0,
            recoverable,
            session: None,
            initializing: None,
            catalog: Catalog::default(),
            info: RuntimeInfo::default(),
            entries: Value::Null,
            early: None,
            saved: false,
            queue: VecDeque::new(),
            queued_bytes: 0,
            request_bytes: 0,
            requests: HashMap::new(),
            client_ids: HashMap::new(),
            reverse: HashMap::new(),
        })
    }

    fn next(&mut self) -> u64 {
        self.serial += 1;
        self.serial
    }

    fn worker(&self, key: Key) -> Result<&Worker> {
        self.workers.get(&key).context("Worker exited before the operation completed")
    }

    fn finish_request(&mut self, internal: &str) -> Option<Request> {
        let request = self.requests.remove(internal)?;
        self.client_ids.remove(&request.id);
        self.request_bytes -= request.bytes();
        Some(request)
    }

    fn can_recover(&self) -> bool {
        self.recoverable && self.session.is_some() && self.catalog.current().is_some() && self.attempts < MAX_RECOVERY
    }

    fn retire(&mut self, key: Key, grace: Duration) {
        if let Some(worker) = self.workers.remove(&key) {
            self.retiring.push(worker.child.retire(grace));
        }
        self.reverse.retain(|_, (owner, _)| *owner != key);
    }

    fn reap(&mut self) -> Result<()> {
        let mut i = 0;
        while i < self.retiring.len() {
            if self.retiring[i].poll()? {
                self.retiring.swap_remove(i);
            } else {
                i += 1;
            }
        }
        Ok(())
    }

    fn receive(&mut self, deadline: Instant) -> Result<Option<Event>> {
        loop {
            self.reap()?;
            if self.interrupt.load(Ordering::Relaxed) {
                self.stopping = true;
            }
            ensure!(!self.stopping, "The MCP client disconnected");
            let wait = deadline.saturating_duration_since(Instant::now());
            if wait.is_zero() {
                return Ok(None);
            }
            let tick = if self.retiring.is_empty() { Duration::from_secs(1) } else { RETIRE_TICK };
            match self.rx.recv_timeout(wait.min(tick)) {
                Ok(evt) => return Ok(Some(evt)),
                Err(RecvTimeoutError::Timeout) => (),
                Err(RecvTimeoutError::Disconnected) => bail!("Supervisor event channel stopped"),
            }
        }
    }

    fn handle(&mut self, event: Event) -> Result<()> {
        match event {
            Event::Frame(Source::Client, frame) => self.dispatch(frame)?,
            Event::Closed(Source::Client, message) => {
                if message != "end of stream" {
                    log!("[bridge-supervisor] {message}");
                }
                self.stopping = true;
            }
            Event::Frame(Source::Worker(key), frame) if self.workers.contains_key(&key) => self.forward(key, frame)?,
            Event::Closed(Source::Worker(key), error) if self.workers.contains_key(&key) => self.exited(key, error)?,
            _ => (),
        }
        Ok(())
    }

    fn serve(&mut self) -> Result<()> {
        process::read_client(self.tx.clone())?;
        let started = Instant::now();
        log!("[bridge-supervisor] preparing {} runtime", self.launch.entry);
        let key = self.spawn_worker(true, None)?;
        self.set_active(key)?;
        self.entries = Value::Null;
        if let Some(early) = self.early.as_ref() {
            let params = early.params.clone();
            if let Err(e) = self.initialize(key, params, None) {
                let _ = self.notify_control(key, "forgetHandshake", Value::Null);
                return Err(e.context("Saved handshake rejected, reconnect MCP"));
            }
            log!(
                "[bridge-supervisor] answered the MCP handshake from the saved copy; worker ready after {} ms",
                started.elapsed().as_millis()
            );
        }
        self.resume_queue()?;
        log!(
            "[bridge-supervisor] supervising {}; installed updates activate after pending work completes",
            self.launch.entry
        );
        while !self.stopping {
            let now = Instant::now();
            if self.prune_at.is_some_and(|at| now >= at) {
                self.prune_at = None;
                if let Some(active) = self.active {
                    let _ = self.notify_control(active, "prune", Value::Null);
                }
            }
            if now >= self.check_at {
                self.check_at = now + self.schedule.poll;
                if self.session.is_some() {
                    self.check()?;
                }
                continue;
            }
            let deadline = self.prune_at.unwrap_or(self.check_at).min(self.check_at);
            if let Some(event) = self.receive(deadline)? {
                self.handle(event)?;
            }
        }
        Ok(())
    }

    fn shutdown(&mut self) {
        self.stopping = true;
        for (_, worker) in self.workers.drain() {
            self.retiring.push(worker.child.retire(CLIENT_DRAIN));
        }
        while !self.retiring.is_empty() {
            if self.reap().is_err() {
                break;
            }
            let _ = self.rx.recv_timeout(Duration::from_millis(15));
        }
        self.output.close();
    }
}

pub fn run(launch: Launch) -> Result<()> {
    let mut supervisor = Supervisor::new(launch)?;
    let result = supervisor.serve();
    let closed = supervisor.stopping;
    supervisor.shutdown();
    if closed {
        Ok(())
    } else {
        result
    }
}
