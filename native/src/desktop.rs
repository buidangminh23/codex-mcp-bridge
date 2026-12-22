use crate::common::{array, quote, quote_optional, wide, Handle};
use crate::process::{details, snapshot, Process};
use std::ffi::OsStr;
use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::{GetLastError, ERROR_PIPE_BUSY, GENERIC_READ, GENERIC_WRITE, HWND, INVALID_HANDLE_VALUE, LPARAM};
use windows_sys::Win32::Graphics::Dwm::DwmGetWindowAttribute;
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, FindClose, FindFirstFileW, FindNextFileW, FILE_FLAG_OVERLAPPED, OPEN_EXISTING, WIN32_FIND_DATAW,
};
use windows_sys::Win32::System::Pipes::{GetNamedPipeServerProcessId, WaitNamedPipeW};
use windows_sys::Win32::UI::WindowsAndMessaging::{EnumWindows, GetWindowTextW, GetWindowThreadProcessId, IsWindowVisible};

const CLOAKED: u32 = 14;
const WINDOW_LIMIT: usize = 256;
const PIPE_PREFIX: &str = r"\\.\pipe\";

struct Collector {
    processes: Vec<Process>,
    rows: Vec<String>,
}

unsafe extern "system" fn collect(window: HWND, state: LPARAM) -> i32 {
    let collector = &mut *(state as *mut Collector);
    let mut cloaked = 0u32;
    if IsWindowVisible(window) == 0 || (DwmGetWindowAttribute(window, CLOAKED, (&raw mut cloaked).cast(), 4) == 0 && cloaked != 0) {
        return 1;
    }
    let mut title = [0u16; 512];
    let length = GetWindowTextW(window, title.as_mut_ptr(), title.len() as i32);
    if length <= 0 {
        return 1;
    }
    let mut pid = 0;
    GetWindowThreadProcessId(window, &mut pid);
    let app = match collector.processes.iter().find(|process| process.pid == pid && !process.name.is_empty()) {
        Some(process) => quote(process.short_name()),
        None => format!("\"Process {pid}\""),
    };
    collector.rows.push(format!("{{\"app\":{app},\"title\":{}}}", quote(&title[..length as usize])));
    i32::from(collector.rows.len() < WINDOW_LIMIT)
}

pub fn windows() -> Option<String> {
    let mut collector = Collector { processes: snapshot()?, rows: Vec::new() };
    let finished = unsafe { EnumWindows(Some(collect), &raw mut collector as LPARAM) };
    if finished == 0 && collector.rows.len() < WINDOW_LIMIT {
        return None;
    }
    Some(array(collector.rows))
}

fn native_pipe(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    ["codex-app-tools-", "codex-browser-use-"].iter().any(|prefix| {
        lower
            .strip_prefix(prefix)
            .is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-'))
    })
}

fn pipe_names() -> Option<Vec<String>> {
    let pattern = wide(OsStr::new(r"\\.\pipe\*"))?;
    let mut names = Vec::new();
    unsafe {
        let mut data: WIN32_FIND_DATAW = std::mem::zeroed();
        let search = FindFirstFileW(pattern.as_ptr(), &mut data);
        if search == INVALID_HANDLE_VALUE {
            return None;
        }
        loop {
            let end = data.cFileName.iter().position(|unit| *unit == 0).unwrap_or(data.cFileName.len());
            if let Ok(name) = String::from_utf16(&data.cFileName[..end]) {
                if native_pipe(&name) {
                    names.push(name);
                }
            }
            if FindNextFileW(search, &mut data) == 0 {
                break;
            }
        }
        FindClose(search);
    }
    names.sort();
    names.truncate(128);
    Some(names)
}

fn server_pid(path: &str) -> Option<u32> {
    let name = wide(OsStr::new(path))?;
    let deadline = Instant::now() + Duration::from_millis(30);
    loop {
        let raw = unsafe {
            CreateFileW(
                name.as_ptr(),
                GENERIC_READ | GENERIC_WRITE,
                0,
                std::ptr::null(),
                OPEN_EXISTING,
                FILE_FLAG_OVERLAPPED,
                std::ptr::null_mut(),
            )
        };
        let error = unsafe { GetLastError() };
        if let Some(client) = Handle::new(raw) {
            let mut pid = 0;
            return (unsafe { GetNamedPipeServerProcessId(client.0, &mut pid) } != 0).then_some(pid);
        }
        let remaining = deadline.saturating_duration_since(Instant::now()).as_millis() as u32;
        if error != ERROR_PIPE_BUSY || remaining == 0 {
            return None;
        }
        unsafe { WaitNamedPipeW(name.as_ptr(), remaining) };
    }
}

pub fn pipes(parent: u32) -> Option<String> {
    let processes = snapshot()?;
    let mut ancestors = Vec::new();
    let mut desktops = Vec::new();
    let mut previous: Option<String> = None;
    let mut next = parent;
    for _ in 0..5 {
        let Some(process) = processes.iter().find(|process| process.pid == next && next != 0) else { break };
        let (path, command) = details(process.pid);
        let text = path.as_deref().map(|path| String::from_utf16_lossy(path).to_lowercase());
        let desktop = process.is("ChatGPT.exe");
        if !desktops.is_empty() && (!desktop || text != previous) {
            break;
        }
        ancestors.push(format!(
            "{{\"pid\":{},\"parentPid\":{},\"executablePath\":{},\"commandLine\":{}}}",
            process.pid,
            process.parent,
            quote_optional(path.as_deref()),
            quote_optional(command.as_deref()),
        ));
        previous = text;
        if desktop {
            desktops.push(process.pid);
            if desktops.len() >= 2 {
                break;
            }
        } else if !process.is("node.exe") && !process.is("codex.exe") {
            break;
        }
        next = process.parent;
    }
    let mut found = Vec::new();
    if ancestors.len() >= 2 && !desktops.is_empty() {
        for name in pipe_names()? {
            let path = format!("{PIPE_PREFIX}{name}");
            if let Some(pid) = server_pid(&path).filter(|pid| desktops.contains(pid)) {
                let units: Vec<u16> = path.encode_utf16().collect();
                found.push(format!("{{\"path\":{},\"serverPid\":{pid}}}", quote(&units)));
            }
        }
    }
    Some(format!("{{\"ancestors\":{},\"pipes\":{}}}", array(ancestors), array(found)))
}
