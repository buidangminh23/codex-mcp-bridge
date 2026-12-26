use crate::wire::{encode, next_line, Frame, CONTROL, CONTROL_LIMIT, QUEUE_LIMIT};
use anyhow::{anyhow, bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::io::{self, BufReader, Read, Write};
#[cfg(unix)]
use std::os::fd::AsFd as OutputHandle;
#[cfg(windows)]
use std::os::windows::io::AsHandle as OutputHandle;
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
    writer: Option<Writer>,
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
        self.items.fetch_sub(1, Ordering::Release);
    }
}

const WRITE_LIMIT: usize = 4 * QUEUE_LIMIT + 8;

#[cfg(unix)]
struct Direct {
    file: std::fs::File,
    socket: bool,
}

#[cfg(unix)]
impl Direct {
    fn new(output: &impl OutputHandle, source: Source) -> Option<Self> {
        use rustix::fs::{fcntl_getfl, fcntl_setfl, OFlags};
        use std::os::unix::fs::FileTypeExt;
        let file = std::fs::File::from(output.as_fd().try_clone_to_owned().ok()?);
        let socket = cfg!(target_os = "linux") && file.metadata().ok()?.file_type().is_socket();
        if !socket {
            if !matches!(source, Source::Worker(_)) {
                return None;
            }
            let flags = fcntl_getfl(&file).ok()?;
            fcntl_setfl(&file, flags | OFlags::NONBLOCK).ok()?;
        }
        Some(Self { file, socket })
    }

    fn write(&self, data: &[u8]) -> usize {
        if self.socket {
            rustix::net::send(&self.file, data, rustix::net::SendFlags::DONTWAIT).unwrap_or(0)
        } else {
            rustix::io::write(&self.file, data).unwrap_or(0)
        }
    }
}

#[cfg(unix)]
fn write_all(output: &mut (impl OutputHandle + Write), mut data: &[u8]) -> io::Result<()> {
    use rustix::event::{poll, PollFd, PollFlags};
    while !data.is_empty() {
        match output.write(data) {
            Ok(0) => return Err(io::ErrorKind::WriteZero.into()),
            Ok(n) => data = &data[n..],
            Err(e) if e.kind() == io::ErrorKind::Interrupted => (),
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                let mut fds = [PollFd::new(output, PollFlags::OUT)];
                if let Err(error) = poll(&mut fds, None) {
                    if error != rustix::io::Errno::INTR {
                        return Err(error.into());
                    }
                }
            }
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

#[cfg(windows)]
fn write_all(output: &mut impl Write, data: &[u8]) -> io::Result<()> {
    output.write_all(data)
}

struct Writer {
    tx: std::sync::mpsc::Sender<(Vec<u8>, usize)>,
    source: Source,
    queue: Arc<PendingWrites>,
    #[cfg(unix)]
    direct: Option<Direct>,
}

impl Writer {
    fn start(
        name: &str,
        mut output: impl Write + OutputHandle + Send + 'static,
        source: Source,
        bus: Bus,
    ) -> Result<(Self, Receiver<()>)> {
        #[cfg(unix)]
        let direct = Direct::new(&output, source);
        let (tx, rx) = std::sync::mpsc::channel::<(Vec<u8>, usize)>();
        let (complete, finished) = sync_channel(1);
        let queue = Arc::<PendingWrites>::default();
        let pending = queue.clone();
        thread(name, move || {
            for (data, offset) in rx {
                let sent = write_all(&mut output, &data[offset..]);
                pending.complete(data.len());
                if let Err(error) = sent {
                    let _ = bus.send(Event::Closed(source, error.to_string()));
                    break;
                }
            }
            let _ = complete.send(());
        })?;
        Ok((
            Self {
                tx,
                queue,
                source,
                #[cfg(unix)]
                direct,
            },
            finished,
        ))
    }

    fn enqueue(&self, data: Vec<u8>, items: usize, bytes: usize) -> Result<()> {
        let n = data.len();
        #[cfg(unix)]
        let offset = if items > 0 && n <= bytes && self.queue.items.load(Ordering::Acquire) == 0 {
            self.direct.as_ref().map_or(0, |out| out.write(&data))
        } else {
            0
        };
        #[cfg(windows)]
        let offset = 0;
        if offset == n {
            return Ok(());
        }
        let pending = self.queue.bytes.fetch_add(n, Ordering::Relaxed);
        let count = self.queue.items.fetch_add(1, Ordering::Relaxed);
        if count >= items.min(WRITE_LIMIT) || pending + n > bytes || self.tx.send((data, offset)).is_err() {
            self.queue.complete(n);
            let target = if self.source == Source::Client { "MCP client output" } else { "Worker write" };
            bail!("{target} queue is full or closed");
        }
        Ok(())
    }
}

pub struct ClientOutput {
    writer: Option<Writer>,
    finished: Receiver<()>,
}

impl ClientOutput {
    pub fn start(bus: Bus) -> Result<Self> {
        #[cfg(unix)]
        let handle = io::stdout().as_fd().try_clone_to_owned()?;
        #[cfg(windows)]
        let handle = io::stdout().as_handle().try_clone_to_owned()?;
        let stdout = std::fs::File::from(handle);
        let (writer, finished) = Writer::start("mcp-client-output", stdout, Source::Client, bus)?;
        Ok(Self { writer: Some(writer), finished })
    }

    pub fn line(&self, data: Vec<u8>) -> Result<()> {
        let writer = self.writer.as_ref().context("MCP client output closed")?;
        writer.enqueue(data, WRITE_LIMIT, CONTROL_LIMIT * 2)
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
        self.writer.take();
        let _ = self.finished.recv_timeout(Duration::from_millis(600));
    }
}

impl Process {
    fn start(cmd: &mut Command, src: Source, bus: Bus) -> Result<Self> {
        let child = cmd.spawn().context("Unable to launch Node.js")?;
        let mut p = Self { child, writer: None, stopped: false };
        let stdout = p.child.stdout.take().context("Missing stdout")?;
        read_stream(stdout, bus.clone(), src)?;
        if matches!(src, Source::Worker(_)) {
            let input = p.child.stdin.take().context("Missing stdin")?;
            p.writer = Some(Writer::start("mcp-output", input, src, bus)?.0);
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
        self.writer.as_ref().context("Worker is closed")?.enqueue(data, items, bytes)
    }

    pub fn finished(&mut self) -> Result<bool> {
        if !self.stopped {
            self.stopped = self.child.try_wait()?.is_some();
        }
        Ok(self.stopped)
    }

    pub fn retire(mut self, grace: Duration) -> Retired {
        self.writer.take();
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

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::net::UnixStream;

    #[test]
    fn socket_writes_preserve_flags_and_queue_the_unsent_tail_in_order() {
        let (output, mut input) = UnixStream::pair().unwrap();
        input.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let (bus, _) = sync_channel(4);
        let expected = rustix::fs::fcntl_getfl(&output).unwrap();
        let witness = output.try_clone().unwrap();
        let (writer, finished) = Writer::start("test-output", output, Source::Client, bus).unwrap();
        assert_eq!(writer.direct.is_some(), cfg!(target_os = "linux"));
        assert_eq!(rustix::fs::fcntl_getfl(&witness).unwrap(), expected);
        drop(witness);
        let body: Vec<u8> = (0..(4 << 20)).map(|i| (i % 251) as u8).collect();
        let (sent, queued) = sync_channel(1);
        thread::spawn(move || {
            writer.enqueue(b"start".to_vec(), 3, 1 << 24).unwrap();
            if writer.direct.is_some() {
                assert_eq!(writer.queue.items.load(Ordering::Acquire), 0);
            }
            writer.enqueue(body.clone(), 3, 1 << 24).unwrap();
            assert!((1..=2).contains(&writer.queue.items.load(Ordering::Acquire)));
            writer.enqueue(b"end".to_vec(), 3, 1 << 24).unwrap();
            assert!(writer.enqueue(b"overflow".to_vec(), 2, 1 << 24).is_err());
            drop(writer);
            sent.send(body).unwrap();
        });
        let body = queued.recv_timeout(Duration::from_secs(5)).expect("Blocked while queueing a socket write");
        let mut received = Vec::new();
        input.read_to_end(&mut received).unwrap();
        finished.recv_timeout(Duration::from_secs(3)).unwrap();
        assert_eq!(received.len(), body.len() + 8);
        assert!(received.starts_with(b"start"));
        assert!(received.ends_with(b"end"));
        assert!(received[5..5 + body.len()] == body);
    }

    #[test]
    fn worker_pipe_resumes_after_backpressure_and_delivers_eof() {
        let (mut reader, input) = io::pipe().unwrap();
        let (bus, _) = sync_channel(4);
        let (writer, finished) = Writer::start("test-worker", input, Source::Worker(1), bus).unwrap();
        assert!(writer.direct.is_some());
        writer.enqueue(b"hello".to_vec(), 4, 1 << 24).unwrap();
        assert_eq!(writer.queue.items.load(Ordering::Acquire), 0);
        writer.enqueue(vec![b'x'; 4 << 20], 4, 1 << 24).unwrap();
        writer.enqueue(b"done".to_vec(), 4, 1 << 24).unwrap();
        drop(writer);
        let drain = thread::spawn(move || {
            let mut data = Vec::new();
            reader.read_to_end(&mut data).unwrap();
            data
        });
        finished.recv_timeout(Duration::from_secs(5)).unwrap();
        let data = drain.join().unwrap();
        assert_eq!(data.len(), (4 << 20) + 9);
        assert!(data.starts_with(b"hello") && data.ends_with(b"done"));
        assert!(data[5..5 + (4 << 20)].iter().all(|b| *b == b'x'));
    }
}
