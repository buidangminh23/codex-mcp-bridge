use crate::common::{array, quote, quote_optional, Handle};
use std::collections::HashSet;
use windows_sys::Wdk::System::SystemInformation::NtQuerySystemInformation;
use windows_sys::Wdk::System::Threading::NtQueryInformationProcess;
use windows_sys::Win32::Foundation::{FILETIME, UNICODE_STRING};
use windows_sys::Win32::System::Threading::{GetProcessTimes, OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION};

const SYSTEM_PROCESS_INFORMATION_CLASS: i32 = 5;
const PROCESS_COMMAND_LINE_CLASS: i32 = 60;
const LENGTH_MISMATCH: i32 = 0xC000_0004_u32 as i32;

#[repr(C)]
#[allow(dead_code)]
struct Entry {
    next: u32,
    threads: u32,
    private_working_set: i64,
    hard_faults: u32,
    threads_peak: u32,
    cycles: u64,
    created: i64,
    user: i64,
    kernel: i64,
    image: UNICODE_STRING,
    priority: i32,
    pid: usize,
    parent: usize,
    handles: u32,
    session: u32,
    unique_key: usize,
    virtual_peak: usize,
    virtual_size: usize,
    page_faults: u32,
    working_set_peak: usize,
    working_set: usize,
}

pub struct Process {
    pub pid: u32,
    pub parent: u32,
    pub name: Vec<u16>,
    created: i64,
    cpu: i64,
    threads: u32,
    working_set: usize,
}

impl Process {
    pub fn is(&self, name: &str) -> bool {
        String::from_utf16_lossy(&self.name).eq_ignore_ascii_case(name)
    }

    pub fn short_name(&self) -> &[u16] {
        let split = self.name.len().saturating_sub(4);
        if String::from_utf16_lossy(&self.name[split..]).eq_ignore_ascii_case(".exe") {
            &self.name[..split]
        } else {
            &self.name
        }
    }
}

fn now() -> i64 {
    let elapsed = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
    (elapsed.as_nanos() / 100) as i64 + 116_444_736_000_000_000
}

pub fn snapshot() -> Option<Vec<Process>> {
    let mut bytes = 1024 * 1024usize;
    for _ in 0..8 {
        let mut buffer = vec![0u64; bytes / 8];
        let mut required = 0;
        let status =
            unsafe { NtQuerySystemInformation(SYSTEM_PROCESS_INFORMATION_CLASS, buffer.as_mut_ptr().cast(), bytes as u32, &mut required) };
        if status == LENGTH_MISMATCH {
            bytes = (bytes * 2).max(required as usize + 65536) & !7;
            continue;
        }
        if status < 0 {
            return None;
        }
        let base = buffer.as_ptr().cast::<u8>();
        let mut offset = 0usize;
        let mut rows = Vec::new();
        loop {
            if offset + size_of::<Entry>() > bytes {
                return None;
            }
            let entry = unsafe { &*base.add(offset).cast::<Entry>() };
            let name = if entry.image.Buffer.is_null() {
                Vec::new()
            } else {
                unsafe { std::slice::from_raw_parts(entry.image.Buffer, entry.image.Length as usize / 2) }.to_vec()
            };
            rows.push(Process {
                pid: entry.pid as u32,
                parent: entry.parent as u32,
                name,
                created: entry.created,
                cpu: entry.kernel + entry.user,
                threads: entry.threads,
                working_set: entry.working_set,
            });
            if entry.next == 0 {
                return Some(rows);
            }
            offset += entry.next as usize;
        }
    }
    None
}

fn open(pid: u32) -> Option<Handle> {
    Handle::new(unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) })
}

fn creation(process: &Handle) -> Option<i64> {
    let zero = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
    let (mut created, mut exited, mut kernel, mut user) = (zero, zero, zero, zero);
    let value = |time: FILETIME| ((time.dwHighDateTime as i64) << 32) | time.dwLowDateTime as i64;
    let read = unsafe { GetProcessTimes(process.0, &mut created, &mut exited, &mut kernel, &mut user) };
    (read != 0 && value(exited) == 0 && value(created) > 0).then(|| value(created))
}

pub fn start(pid: u32) -> Option<String> {
    if pid == 0 {
        return None;
    }
    creation(&open(pid)?).map(|value| format!("\"{value}\""))
}

pub fn ancestry(first: u32, limit: u32) -> Option<String> {
    let mut child = now();
    let processes = snapshot()?;
    let mut seen = HashSet::new();
    let mut rows = Vec::new();
    let mut next = first;
    while next > 0 && rows.len() < limit.min(8) as usize && seen.insert(next) {
        let Some(process) = processes.iter().find(|process| process.pid == next) else { break };
        let Some(created) = open(next).as_ref().and_then(creation) else { break };
        if created != process.created || created > child {
            break;
        }
        rows.push(format!("{{\"pid\":{next},\"parentPid\":{},\"processStart\":\"{created}\"}}", process.parent));
        child = created;
        next = process.parent;
    }
    Some(array(rows))
}

fn image_path(process: &Handle) -> Option<Vec<u16>> {
    let mut buffer = vec![0u16; 32768];
    let mut length = buffer.len() as u32;
    if unsafe { QueryFullProcessImageNameW(process.0, 0, buffer.as_mut_ptr(), &mut length) } == 0 {
        return None;
    }
    buffer.truncate(length as usize);
    Some(buffer)
}

fn command_line(process: &Handle) -> Option<Vec<u16>> {
    let mut required = 0;
    unsafe { NtQueryInformationProcess(process.0, PROCESS_COMMAND_LINE_CLASS, std::ptr::null_mut(), 0, &mut required) };
    if (required as usize) < size_of::<UNICODE_STRING>() || required > 1024 * 1024 {
        return None;
    }
    let mut buffer = vec![0u64; (required as usize).div_ceil(8)];
    let status =
        unsafe { NtQueryInformationProcess(process.0, PROCESS_COMMAND_LINE_CLASS, buffer.as_mut_ptr().cast(), required, &mut required) };
    if status < 0 {
        return None;
    }
    let text = unsafe { &*buffer.as_ptr().cast::<UNICODE_STRING>() };
    if text.Buffer.is_null() || text.Length == 0 {
        return None;
    }
    Some(unsafe { std::slice::from_raw_parts(text.Buffer, text.Length as usize / 2) }.to_vec())
}

pub fn details(pid: u32) -> (Option<Vec<u16>>, Option<Vec<u16>>) {
    match open(pid) {
        Some(process) => (image_path(&process), command_line(&process)),
        None => (None, None),
    }
}

pub fn paths(pids: &str) -> Option<String> {
    let pids: Vec<u32> = pids.split(',').map(|pid| pid.parse().ok()).collect::<Option<_>>()?;
    Some(array(pids.into_iter().map(|pid| {
        let path = open(pid).and_then(|process| image_path(&process));
        format!("{{\"pid\":{pid},\"executable\":{}}}", quote_optional(path.as_deref()))
    })))
}

pub fn list(names: Option<&str>) -> Option<String> {
    let names: Option<HashSet<String>> = names.map(|names| names.split(',').map(str::to_ascii_lowercase).collect());
    let time = now();
    let own = std::process::id();
    let rows = snapshot()?.into_iter().filter_map(|process| {
        let short = String::from_utf16_lossy(process.short_name()).to_ascii_lowercase();
        if process.pid == 0 || process.pid == own || names.as_ref().is_some_and(|names| !names.contains(&short)) {
            return None;
        }
        let (path, command) = details(process.pid);
        let cpu = (process.cpu as f64 / 1_000_000.0).round_ties_even() / 10.0;
        let uptime = if process.created > 0 { ((time - process.created) / 10_000_000).max(0).to_string() } else { "null".into() };
        Some(format!(
            "{{\"pid\":{},\"parentPid\":{},\"name\":{},\"executable\":{},\"commandLine\":{},\"memoryBytes\":{},\"cpuSeconds\":{cpu},\"uptimeSeconds\":{uptime},\"threads\":{}}}",
            process.pid,
            process.parent,
            quote(process.short_name()),
            quote_optional(path.as_deref()),
            quote_optional(command.as_deref()),
            process.working_set,
            process.threads,
        ))
    });
    Some(array(rows))
}
