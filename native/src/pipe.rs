use crate::acl::{build_acl, read_security};
use crate::common::{token_sid, trusted, wide, Handle};
use std::ffi::OsStr;
use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::{
    GetLastError, ERROR_ACCESS_DENIED, ERROR_FILE_NOT_FOUND, ERROR_PIPE_BUSY, GENERIC_READ, GENERIC_WRITE,
};
use windows_sys::Win32::Security::Authorization::{SetSecurityInfo, SE_KERNEL_OBJECT};
use windows_sys::Win32::Security::{
    ImpersonateAnonymousToken, RevertToSelf, TokenOwner, TokenUser, DACL_SECURITY_INFORMATION, OWNER_SECURITY_INFORMATION,
    PROTECTED_DACL_SECURITY_INFORMATION,
};
use windows_sys::Win32::Storage::FileSystem::{CreateFileW, OPEN_EXISTING, SECURITY_IDENTIFICATION, SECURITY_SQOS_PRESENT};
use windows_sys::Win32::System::Pipes::{GetNamedPipeServerProcessId, WaitNamedPipeW};
use windows_sys::Win32::System::Threading::{GetCurrentThread, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};

const PIPE_FULL_CONTROL: u32 = 0x1F_019F;

fn owned_name(name: &str) -> bool {
    let Some(name) = name.strip_prefix("LOCAL\\") else { return false };
    let named = ["codex-native-relay-", "codex-bridge-", "cc-msg-"].iter().any(|prefix| {
        name.strip_prefix(prefix).is_some_and(|rest| {
            !rest.is_empty() && rest.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'))
        })
    });
    named
        || name
            .strip_prefix("minhspark-agent-relay-")
            .is_some_and(|rest| rest.len() == 24 && rest.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f')))
}

fn connect(name: &[u16]) -> Option<Handle> {
    let deadline = Instant::now() + Duration::from_millis(3000);
    loop {
        let raw = unsafe {
            CreateFileW(
                name.as_ptr(),
                PIPE_FULL_CONTROL,
                0,
                std::ptr::null(),
                OPEN_EXISTING,
                SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION,
                std::ptr::null_mut(),
            )
        };
        let error = unsafe { GetLastError() };
        if let Some(handle) = Handle::new(raw) {
            return Some(handle);
        }
        let remaining = deadline.saturating_duration_since(Instant::now()).as_millis() as u32;
        match error {
            _ if remaining == 0 => return None,
            ERROR_PIPE_BUSY => {
                unsafe { WaitNamedPipeW(name.as_ptr(), remaining) };
            }
            ERROR_FILE_NOT_FOUND => std::thread::sleep(Duration::from_millis(10)),
            _ => return None,
        }
    }
}

fn anonymous_error(name: &[u16], access: u32) -> Option<u32> {
    unsafe {
        if ImpersonateAnonymousToken(GetCurrentThread()) == 0 {
            return None;
        }
        let raw = CreateFileW(name.as_ptr(), access, 0, std::ptr::null(), OPEN_EXISTING, 0, std::ptr::null_mut());
        let error = GetLastError();
        if RevertToSelf() == 0 {
            std::process::abort();
        }
        Some(if Handle::new(raw).is_some() { 0 } else { error })
    }
}

fn served_by(pipe: &Handle, expected: u32) -> bool {
    let mut pid = 0;
    unsafe { GetNamedPipeServerProcessId(pipe.0, &mut pid) != 0 && pid == expected }
}

pub fn protect(name: &str, server: u32) -> Option<String> {
    if !owned_name(name) {
        return None;
    }
    let path = wide(OsStr::new(&format!(r"\\.\pipe\{name}")))?;
    let pipe = connect(&path)?;
    if !served_by(&pipe, server) {
        return None;
    }
    let user = trusted()?.user;
    let process = Handle::new(unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, server) })?;
    if token_sid(process.0, TokenUser)? != user {
        return None;
    }
    let before = read_security(pipe.0, SE_KERNEL_OBJECT)?;
    if before.owner != user && before.owner != token_sid(process.0, TokenOwner)? {
        return None;
    }
    let acl = build_acl(std::slice::from_ref(&user), PIPE_FULL_CONTROL, 0)?;
    let status = unsafe {
        SetSecurityInfo(
            pipe.0,
            SE_KERNEL_OBJECT,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            user.as_ptr().cast_mut().cast(),
            std::ptr::null_mut(),
            acl.as_ptr().cast(),
            std::ptr::null(),
        )
    };
    if status != 0 || !served_by(&pipe, server) {
        return None;
    }
    let after = read_security(pipe.0, SE_KERNEL_OBJECT)?;
    let aces = after.aces?;
    let restricted = after.owner == user
        && after.protected
        && aces.len() == 1
        && !aces[0].inherited()
        && aces[0].sid.as_ref() == Some(&user)
        && aces[0].mask == PIPE_FULL_CONTROL;
    if !restricted {
        return None;
    }
    let read = anonymous_error(&path, GENERIC_READ)?;
    let duplex = anonymous_error(&path, GENERIC_READ | GENERIC_WRITE)?;
    if read != ERROR_ACCESS_DENIED || duplex != ERROR_ACCESS_DENIED {
        return None;
    }
    Some(format!(
        "{{\"serverMatches\":true,\"serverUserMatches\":true,\"ownerMatches\":true,\"protected\":true,\"aceCount\":1,\"rights\":{PIPE_FULL_CONTROL},\"anonymousDenied\":true,\"readError\":{read},\"duplexError\":{duplex}}}"
    ))
}
