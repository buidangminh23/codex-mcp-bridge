use crate::wire::{encode, next_line, Frame, CONTROL, CONTROL_LIMIT, QUEUE_LIMIT};
use anyhow::{anyhow, bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::io::{self, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{sync_channel, Receiver, SyncSender};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

pub type Key = u64;
pub type Bus = SyncSender<Event>;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Source {
    Client,
    Prepare(Key),
    Worker(Key),
}

pub enum Event {
    Frame(Source, Frame),
    Control(Source, Value),
    Closed(Source, String),
}

fn thread(name: &str, task: impl FnOnce() + Send + 'static) -> Result<()> {
    thread::Builder::new().name(name.to_owned()).stack_size(512 * 1024).spawn(task)?;
    Ok(())
}

fn reader(input: impl Read, bus: &Bus, src: Source) -> Result<()> {
    let mut reader = BufReader::with_capacity(32 * 1024, input);
    while let Some(bytes) = next_line(&mut reader, matches!(src, Source::Worker(_)))? {
        let event = match src {
            Source::Prepare(_) => Event::Control(src, serde_json::from_slice(&bytes)?),
            Source::Worker(_) if bytes[0] == CONTROL => Event::Control(src, serde_json::from_slice(&bytes[1..])?),
            _ => Event::Frame(src, Frame::parse(bytes)?),
        };
        if bus.send(event).is_err() {
            break;
        }
    }
    Ok(())
}

fn read_stream(input: impl Read + Send + 'static, bus: Bus, source: Source) -> Result<()> {
    thread("mcp-input", move || {
        let reason =
            reader(input, &bus, source).err().map_or_else(|| "end of stream".to_owned(), |error| error.to_string());
        let _ = bus.send(Event::Closed(source, reason));
    })
}

pub fn read_client(bus: Bus) -> Result<()> {
    read_stream(io::stdin(), bus, Source::Client)
}

#[cfg(unix)]
pub fn blocking_stdio() -> Result<()> {
    use rustix::fs::{fcntl_getfl, fcntl_setfl, OFlags};
    use std::os::fd::AsFd;
    let input = io::stdin();
    let output = io::stdout();
    for fd in [input.as_fd(), output.as_fd()] {
        let flags = fcntl_getfl(fd)?;
        if flags.contains(OFlags::NONBLOCK) {
            fcntl_setfl(fd, flags & !OFlags::NONBLOCK)?;
        }
    }
    Ok(())
}

fn command(node: &Path) -> Command {
    let mut cmd = Command::new(node);
    cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::inherit());
    cmd.env_remove("NODE_CHANNEL_FD").env_remove("NODE_CHANNEL_SERIALIZATION_MODE").env_remove("BRIDGE_MCP_CONTEXT");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    cmd
}

#[derive(Clone, Debug)]
pub struct Launch {
    pub node: PathBuf,
    pub script: PathBuf,
    pub root: PathBuf,
    pub entry: String,
    pub follow: bool,
    pub early: bool,
    pub pipe: Option<String>,
}

impl Launch {
    fn prepare_command(&self, mode: &str, expected: &str) -> Command {
        let mut cmd = command(&self.node);
        if let Some(pipe) = &self.pipe {
            cmd.env("CODEX_APP_TOOLS_PIPE_PATH", pipe);
        }
        cmd.arg(self.script.with_file_name("supervisor-prepare.mjs"))
            .arg(&self.root)
            .arg(&self.entry)
            .arg(mode)
            .arg(if self.follow { "1" } else { "0" })
            .arg(if self.early { "1" } else { "0" })
            .arg(expected);
        cmd
    }

    pub fn version(&self) -> Result<()> {
        let output = self.prepare_command("version", "").output()?;
        let info: Value = serde_json::from_slice(&output.stdout)?;
        println!("{}", info["version"].as_str().context("Could not read the bridge version")?);
        Ok(())
    }

    pub fn prepare(&self, key: Key, initial: bool, expected: &str, bus: Bus) -> Result<Process> {
        let mode = if initial { "first" } else { "replacement" };
        Process::start(&mut self.prepare_command(mode, expected), Source::Prepare(key), bus)
    }
}

#[derive(Deserialize, Debug, Clone, PartialEq, Eq)]
pub struct Revision {
    pub revision: String,
    pub routing: Option<bool>,
    pub root: PathBuf,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Release {
    #[serde(flatten)]
    pub source: Revision,
    pub context: Value,
    pub node: PathBuf,
    pub node_version: String,
    pub version: String,
    pub watched: Vec<PathBuf>,
    pub loader: String,
    pub copy: String,
    pub pipe: Option<String>,
    pub claude: Option<String>,
}

impl Release {
    pub fn start(&self, key: Key, entry: &str, bus: Bus) -> Result<Process> {
        let mut cmd = command(&self.node);
        let directory = Path::new(self.context["directory"].as_str().context("Missing prepared directory")?);
        cmd.arg("--import")
            .arg(&self.loader)
            .arg(directory.join("src").join(entry))
            .env("CODEX_BRIDGE_WORKER", "1")
            .env("CODEX_BRIDGE_STAGED", "1")
            .env("CODEX_BRIDGE_SOURCE_ROOT", &self.source.root)
            .env("BRIDGE_MCP_CONTEXT", serde_json::to_string(&self.context)?);
        if let Some(pipe) = &self.pipe {
            cmd.env("CODEX_APP_TOOLS_PIPE_PATH", pipe);
        }
        if let Some(claude) = &self.claude {
            cmd.env("CLAUDE_DESKTOP_USER_DATA", claude);
        }
        Process::start(&mut cmd, Source::Worker(key), bus)
    }
}

pub struct Process {
    child: Child,
    tx: Option<SyncSender<Vec<u8>>>,
    queue: Arc<PendingWrites>,
    stopped: bool,
}

#[derive(Default)]
struct PendingWrites {
    bytes: AtomicUsize,
    items: AtomicUsize,
}

impl PendingWrites {
    fn complete(&self, n: usize) {
        self.bytes.fetch_sub(n, Ordering::Relaxed);
        self.items.fetch_sub(1, Ordering::Relaxed);
    }
}

const WRITE_LIMIT: usize = 4 * QUEUE_LIMIT + 8;

pub struct ClientOutput {
    tx: Option<SyncSender<Vec<u8>>>,
    pending: Arc<PendingWrites>,
    finished: Receiver<()>,
}

impl ClientOutput {
    pub fn start(bus: Bus) -> Result<Self> {
        #[cfg(unix)]
        use std::os::fd::AsFd;
        #[cfg(windows)]
        use std::os::windows::io::AsHandle;
        #[cfg(unix)]
        let handle = io::stdout().as_fd().try_clone_to_owned()?;
        #[cfg(windows)]
        let handle = io::stdout().as_handle().try_clone_to_owned()?;
        let mut stdout = std::fs::File::from(handle);
        let (tx, rx) = sync_channel::<Vec<u8>>(WRITE_LIMIT);
        let (complete, finished) = sync_channel(1);
        let pending = Arc::<PendingWrites>::default();
        let queue = pending.clone();
        thread("mcp-client-output", move || {
            for data in rx {
                let sent = stdout.write_all(&data);
                queue.complete(data.len());
                if let Err(error) = sent {
                    let _ = bus.send(Event::Closed(Source::Client, error.to_string()));
                    break;
                }
            }
            let _ = complete.send(());
        })?;
        Ok(Self { tx: Some(tx), pending, finished })
    }

    pub fn line(&self, data: Vec<u8>) -> Result<()> {
        let tx = self.tx.as_ref().context("MCP client output closed")?;
        let n = data.len();
        let pending = self.pending.bytes.fetch_add(n, Ordering::Relaxed);
        self.pending.items.fetch_add(1, Ordering::Relaxed);
        if pending + n > CONTROL_LIMIT * 2 || tx.try_send(data).is_err() {
            self.pending.complete(n);
            bail!("MCP client output queue is full or closed");
        }
        Ok(())
    }

    pub fn send(&self, value: &impl Serialize) -> Result<()> {
        self.line(encode(value, false)?)
    }

    pub fn reply(&self, id: &Value, result: &Value) -> Result<()> {
        #[derive(Serialize)]
        struct Response<'a> {
            jsonrpc: &'static str,
            id: &'a Value,
            result: &'a Value,
        }
        self.send(&Response { jsonrpc: "2.0", id, result })
    }

    pub fn close(&mut self) {
        self.tx.take();
        let _ = self.finished.recv_timeout(Duration::from_millis(600));
    }
}

impl Process {
    fn start(cmd: &mut Command, src: Source, bus: Bus) -> Result<Self> {
        let child = cmd.spawn().context("Unable to launch Node.js")?;
        let mut p = Self { child, tx: None, queue: Arc::default(), stopped: false };
        let stdout = p.child.stdout.take().context("Missing stdout")?;
        read_stream(stdout, bus.clone(), src)?;
        if matches!(src, Source::Worker(_)) {
            let mut input = p.child.stdin.take().context("Missing stdin")?;
            let (tx, rx) = sync_channel::<Vec<u8>>(WRITE_LIMIT);
            p.tx = Some(tx);
            let queue = p.queue.clone();
            thread("mcp-output", move || {
                for data in rx {
                    let sent = input.write_all(&data);
                    queue.complete(data.len());
                    if let Err(error) = sent {
                        let _ = bus.send(Event::Closed(src, error.to_string()));
                        break;
                    }
                }
            })?;
        }
        Ok(p)
    }

    pub fn pid(&self) -> u32 {
        self.child.id()
    }

    pub fn send(&self, data: Vec<u8>) -> Result<()> {
        self.enqueue(data, WRITE_LIMIT, CONTROL_LIMIT * 3)
    }

    pub fn send_client(&self, data: Vec<u8>, request: bool) -> Result<()> {
        if request {
            self.enqueue(data, QUEUE_LIMIT, CONTROL_LIMIT + 4096)
        } else {
            self.enqueue(data, QUEUE_LIMIT * 2, CONTROL_LIMIT + 256 * 1024)
        }
    }

    fn enqueue(&self, data: Vec<u8>, items: usize, bytes: usize) -> Result<()> {
        let tx = self.tx.as_ref().context("Worker is closed")?;
        let n = data.len();
        let pending = self.queue.bytes.fetch_add(n, Ordering::Relaxed);
        let count = self.queue.items.fetch_add(1, Ordering::Relaxed);
        if count >= items || pending + n > bytes || tx.try_send(data).is_err() {
            self.queue.complete(n);
            bail!("Worker write queue is full or closed");
        }
        Ok(())
    }

    pub fn finished(&mut self) -> Result<bool> {
        if !self.stopped {
            self.stopped = self.child.try_wait()?.is_some();
        }
        Ok(self.stopped)
    }

    pub fn retire(mut self, grace: Duration) -> Retired {
        self.tx.take();
        self.child.stdin.take();
        Retired { process: self, deadline: Instant::now() + grace }
    }

    fn terminate(&mut self) -> Result<()> {
        if !self.finished()? {
            if let Err(error) = self.child.kill() {
                if !self.finished()? {
                    return Err(anyhow!("Unable to terminate retired worker: {error}"));
                }
            }
            self.child.wait()?;
            self.stopped = true;
        }
        Ok(())
    }
}

impl Drop for Process {
    fn drop(&mut self) {
        let _ = self.terminate();
    }
}

pub struct Retired {
    process: Process,
    deadline: Instant,
}

impl Retired {
    pub fn poll(&mut self) -> Result<bool> {
        if Instant::now() >= self.deadline {
            self.process.terminate()?;
        }
        self.process.finished()
    }
}
