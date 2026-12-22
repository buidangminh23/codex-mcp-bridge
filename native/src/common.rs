use std::ffi::OsStr;
use std::fmt::Write;
use std::os::windows::ffi::OsStrExt;
use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::Security::{
    CopySid, CreateWellKnownSid, GetLengthSid, GetTokenInformation, TokenUser, WinBuiltinAdministratorsSid, WinLocalSystemSid,
    TOKEN_INFORMATION_CLASS, TOKEN_QUERY, WELL_KNOWN_SID_TYPE,
};
use windows_sys::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_EXPAND_SZ, RRF_RT_REG_SZ};
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

pub struct Handle(pub HANDLE);

impl Handle {
    pub fn new(raw: HANDLE) -> Option<Self> {
        (!raw.is_null() && raw != INVALID_HANDLE_VALUE).then_some(Self(raw))
    }
}

impl Drop for Handle {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.0) };
    }
}

pub fn wide(value: &OsStr) -> Option<Vec<u16>> {
    let mut units: Vec<u16> = value.encode_wide().collect();
    if units.is_empty() || units.contains(&0) {
        return None;
    }
    units.push(0);
    Some(units)
}

pub fn quote(units: &[u16]) -> String {
    let mut out = String::with_capacity(units.len() + 2);
    out.push('"');
    for character in char::decode_utf16(units.iter().copied()) {
        match character.unwrap_or(char::REPLACEMENT_CHARACTER) {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            c if (c as u32) < 0x20 => write!(out, "\\u{:04x}", c as u32).unwrap(),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

pub fn quote_optional(units: Option<&[u16]>) -> String {
    units.map_or_else(|| "null".into(), quote)
}

pub fn array(rows: impl IntoIterator<Item = String>) -> String {
    format!("[{}]", rows.into_iter().collect::<Vec<_>>().join(","))
}

pub type Sid = Vec<u8>;

pub fn copy_sid(source: *mut std::ffi::c_void) -> Option<Sid> {
    unsafe {
        let length = GetLengthSid(source);
        let mut sid = vec![0u8; length as usize];
        (CopySid(length, sid.as_mut_ptr().cast(), source) != 0).then_some(sid)
    }
}

fn well_known(kind: WELL_KNOWN_SID_TYPE) -> Option<Sid> {
    let mut sid = vec![0u8; 68];
    let mut length = sid.len() as u32;
    let created = unsafe { CreateWellKnownSid(kind, std::ptr::null_mut(), sid.as_mut_ptr().cast(), &mut length) };
    sid.truncate(length as usize);
    (created != 0).then_some(sid)
}

pub fn token_sid(process: HANDLE, kind: TOKEN_INFORMATION_CLASS) -> Option<Sid> {
    unsafe {
        let mut raw = std::ptr::null_mut();
        if OpenProcessToken(process, TOKEN_QUERY, &mut raw) == 0 {
            return None;
        }
        let token = Handle::new(raw)?;
        let mut required = 0;
        GetTokenInformation(token.0, kind, std::ptr::null_mut(), 0, &mut required);
        if (required as usize) < size_of::<usize>() || required > 65536 {
            return None;
        }
        let mut buffer = vec![0usize; (required as usize).div_ceil(size_of::<usize>())];
        if GetTokenInformation(token.0, kind, buffer.as_mut_ptr().cast(), required, &mut required) == 0 {
            return None;
        }
        copy_sid(buffer[0] as *mut _)
    }
}

pub struct Trusted {
    pub user: Sid,
    pub all: Vec<Sid>,
}

pub fn trusted() -> Option<Trusted> {
    let user = token_sid(unsafe { GetCurrentProcess() }, TokenUser)?;
    let mut all = vec![user.clone()];
    for sid in [well_known(WinLocalSystemSid)?, well_known(WinBuiltinAdministratorsSid)?] {
        if !all.contains(&sid) {
            all.push(sid);
        }
    }
    Some(Trusted { user, all })
}

pub fn user_setting(name: &OsStr) -> Option<String> {
    let name = wide(name)?;
    let key = wide(OsStr::new("Environment"))?;
    let mut buffer = vec![0u16; 32768];
    let mut bytes = (buffer.len() * 2) as u32;
    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            key.as_ptr(),
            name.as_ptr(),
            RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ,
            std::ptr::null_mut(),
            buffer.as_mut_ptr().cast(),
            &mut bytes,
        )
    };
    match status {
        0 => {
            let end = buffer.iter().position(|unit| *unit == 0)?;
            Some(quote(&buffer[..end]))
        }
        2 => Some("null".into()),
        _ => None,
    }
}
