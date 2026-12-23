use crate::common::{array, copy_sid, quote, trusted, wide, Handle, Sid, Trusted};
use std::ffi::{OsStr, OsString};
use std::io::Read;
use std::os::windows::ffi::OsStringExt;
use windows_sys::Win32::Foundation::{LocalFree, HANDLE};
use windows_sys::Win32::Security::Authorization::{GetSecurityInfo, SetNamedSecurityInfoW, SE_FILE_OBJECT, SE_OBJECT_TYPE};
use windows_sys::Win32::Security::{
    AddAccessAllowedAceEx, GetSecurityDescriptorControl, InitializeAcl, ACCESS_ALLOWED_ACE, ACL, ACL_REVISION, CONTAINER_INHERIT_ACE,
    DACL_SECURITY_INFORMATION, INHERITED_ACE, INHERIT_ONLY_ACE, OBJECT_INHERIT_ACE, OWNER_SECURITY_INFORMATION,
    PROTECTED_DACL_SECURITY_INFORMATION, SE_DACL_PROTECTED,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_ALL_ACCESS, FILE_ATTRIBUTE_DIRECTORY,
    FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE,
    FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING, READ_CONTROL,
};

pub struct Ace {
    pub sid: Option<Sid>,
    pub mask: u32,
    flags: u32,
}

impl Ace {
    pub fn inherited(&self) -> bool {
        self.flags & INHERITED_ACE != 0
    }
}

pub struct Security {
    pub owner: Sid,
    pub protected: bool,
    pub aces: Option<Vec<Ace>>,
}

const ACL_HEADER_BYTES: usize = size_of::<ACL>();
const ACE_HEADER_BYTES: usize = 4;
const ACE_SID_OFFSET: usize = 8;
const SID_HEADER_BYTES: usize = 8;

fn allowed_ace(body: &[u8]) -> Option<(Sid, u32)> {
    let mask = u32::from_le_bytes(body.get(ACE_HEADER_BYTES..ACE_SID_OFFSET)?.try_into().ok()?);
    let sid = body.get(ACE_SID_OFFSET..)?;
    let authorities = *sid.get(1)? as usize;
    if sid[0] != 1 || authorities > 15 {
        return None;
    }
    Some((sid.get(..SID_HEADER_BYTES + authorities * 4)?.to_vec(), mask))
}

fn parse_aces(acl: &[u8], count: usize) -> Option<Vec<Ace>> {
    let mut rest = acl.get(ACL_HEADER_BYTES..)?;
    let mut aces = Vec::with_capacity(count);
    for _ in 0..count {
        let header = rest.get(..ACE_HEADER_BYTES)?;
        let (kind, flags, size) = (header[0], header[1] as u32, u16::from_le_bytes([header[2], header[3]]) as usize);
        if size < ACE_HEADER_BYTES {
            return None;
        }
        let body = rest.get(..size)?;
        let (sid, mask) = if kind == 0 { allowed_ace(body).map(|(sid, mask)| (Some(sid), mask))? } else { (None, 0) };
        aces.push(Ace { sid, mask, flags });
        rest = &rest[size..];
    }
    Some(aces)
}

unsafe fn read_aces(dacl: *const ACL) -> Option<Vec<Ace>> {
    let header = dacl.as_ref()?;
    parse_aces(std::slice::from_raw_parts(dacl.cast::<u8>(), header.AclSize as usize), header.AceCount as usize)
}

pub fn read_security(handle: HANDLE, kind: SE_OBJECT_TYPE) -> Option<Security> {
    unsafe {
        let (mut owner, mut descriptor) = (std::ptr::null_mut(), std::ptr::null_mut());
        let mut dacl: *mut ACL = std::ptr::null_mut();
        let status = GetSecurityInfo(
            handle,
            kind,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
            &mut owner,
            std::ptr::null_mut(),
            &mut dacl,
            std::ptr::null_mut(),
            &mut descriptor,
        );
        if status != 0 {
            return None;
        }
        let result = (|| {
            let (mut control, mut revision) = (0, 0);
            if owner.is_null() || GetSecurityDescriptorControl(descriptor, &mut control, &mut revision) == 0 {
                return None;
            }
            let aces = if dacl.is_null() { None } else { Some(read_aces(dacl)?) };
            Some(Security { owner: copy_sid(owner)?, protected: control & SE_DACL_PROTECTED != 0, aces })
        })();
        LocalFree(descriptor);
        result
    }
}

pub fn build_acl(sids: &[Sid], mask: u32, flags: u32) -> Option<Vec<u32>> {
    let bytes = size_of::<ACL>() + sids.iter().map(|sid| size_of::<ACCESS_ALLOWED_ACE>() + sid.len()).sum::<usize>();
    let mut buffer = vec![0u32; bytes.div_ceil(4)];
    let length = (buffer.len() * 4) as u32;
    let acl = buffer.as_mut_ptr().cast::<ACL>();
    unsafe {
        if InitializeAcl(acl, length, ACL_REVISION) == 0 {
            return None;
        }
        for sid in sids {
            if AddAccessAllowedAceEx(acl, ACL_REVISION, flags, mask, sid.as_ptr().cast_mut().cast()) == 0 {
                return None;
            }
        }
    }
    Some(buffer)
}

fn open(path: &OsStr, directory: bool) -> Option<Handle> {
    let name = wide(path)?;
    let handle = Handle::new(unsafe {
        CreateFileW(
            name.as_ptr(),
            READ_CONTROL | FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            std::ptr::null(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            std::ptr::null_mut(),
        )
    })?;
    let mut information: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    if unsafe { GetFileInformationByHandle(handle.0, &mut information) } == 0 {
        return None;
    }
    let attributes = information.dwFileAttributes;
    let expected = attributes & FILE_ATTRIBUTE_REPARSE_POINT == 0 && (attributes & FILE_ATTRIBUTE_DIRECTORY != 0) == directory;
    expected.then_some(handle)
}

fn is_directory(kind: &str) -> Option<bool> {
    match kind {
        "directory" => Some(true),
        "file" => Some(false),
        _ => None,
    }
}

fn set(path: &OsStr, owner: Option<&Sid>, acl: &[u32]) -> Option<()> {
    let name = wide(path)?;
    let mut information = DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION;
    let mut owner_sid = std::ptr::null_mut();
    if let Some(sid) = owner {
        information |= OWNER_SECURITY_INFORMATION;
        owner_sid = sid.as_ptr().cast_mut().cast();
    }
    let status = unsafe {
        SetNamedSecurityInfoW(
            name.as_ptr(),
            SE_FILE_OBJECT,
            information,
            owner_sid,
            std::ptr::null_mut(),
            acl.as_ptr().cast(),
            std::ptr::null(),
        )
    };
    (status == 0).then_some(())
}

struct State {
    json: String,
    private: bool,
}

fn state(path: &OsStr, directory: bool, protect: bool, trusted: &Trusted) -> Option<State> {
    let handle = open(path, directory)?;
    let mut security = read_security(handle.0, SE_FILE_OBJECT)?;
    if !trusted.all.contains(&security.owner) {
        return None;
    }
    if protect {
        let acl = build_acl(&trusted.all, FILE_ALL_ACCESS, OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE)?;
        set(path, None, &acl)?;
        security = read_security(handle.0, SE_FILE_OBJECT)?;
    }
    let owner = trusted.all.contains(&security.owner);
    let aces = security.aces.unwrap_or_default();
    let allowed = !aces.is_empty() && aces.iter().all(|ace| ace.sid.as_ref().is_some_and(|sid| trusted.all.contains(sid)));
    let control = aces.iter().any(|ace| {
        ace.sid.as_ref() == Some(&trusted.user) && ace.mask & FILE_ALL_ACCESS == FILE_ALL_ACCESS && ace.flags & INHERIT_ONLY_ACE == 0
    });
    let protected = security.protected;
    let kind = if directory { "directory" } else { "file" };
    Some(State {
        json: format!(
            "{{\"ownerTrusted\":{owner},\"allowedPrincipalsOnly\":{allowed},\"currentUserFullControl\":{control},\"protected\":{protected},\"noReparse\":true,\"kind\":\"{kind}\"}}"
        ),
        private: owner && allowed && control && protected,
    })
}

pub fn private_state(path: &OsStr, kind: &str, mode: &str) -> Option<String> {
    let directory = is_directory(kind)?;
    let protect = match (mode, directory) {
        ("assert", _) => false,
        ("protect", true) => true,
        _ => return None,
    };
    Some(state(path, directory, protect, &trusted()?)?.json)
}

pub fn private_batch(root: &OsStr) -> Option<String> {
    let mut input = String::new();
    std::io::stdin().lock().take(1024 * 1024 + 1).read_to_string(&mut input).ok()?;
    let names: Vec<&str> = if input.is_empty() { Vec::new() } else { input.split('\n').collect() };
    if input.len() > 1024 * 1024 || names.len() > 1024 {
        return None;
    }
    let trusted = trusted()?;
    let directory = state(root, true, false, &trusted)?;
    if !directory.private {
        return None;
    }
    let mut prefix = wide(root)?;
    prefix.pop();
    if prefix.last() != Some(&(b'\\' as u16)) {
        prefix.push(b'\\' as u16);
    }
    let mut files = Vec::with_capacity(names.len());
    for name in names {
        let unsafe_name = name.is_empty() || name == "." || name == "..";
        if unsafe_name || name.chars().any(|c| matches!(c, '\\' | '/' | ':') || c.is_control()) {
            return None;
        }
        let units: Vec<u16> = name.encode_utf16().collect();
        let path = OsString::from_wide(&[prefix.as_slice(), units.as_slice()].concat());
        let entry = state(&path, false, false, &trusted)?;
        files.push(format!("{{\"name\":{},\"state\":{}}}", quote(&units), entry.json));
    }
    Some(format!("{{\"directory\":{},\"files\":{}}}", directory.json, array(files)))
}

pub fn authority(path: &OsStr, kind: &str, mode: &str) -> Option<String> {
    let directory = is_directory(kind)?;
    let user = trusted()?.user;
    let handle = open(path, directory)?;
    match mode {
        "protect" => {
            let flags = if directory { OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE } else { 0 };
            set(path, Some(&user), &build_acl(std::slice::from_ref(&user), FILE_ALL_ACCESS, flags)?)?;
        }
        "assert" => {}
        _ => return None,
    }
    let security = read_security(handle.0, SE_FILE_OBJECT)?;
    let aces = security.aces?;
    let exact = security.owner == user && (!directory || security.protected) && aces.len() == 1 && aces[0].sid.as_ref() == Some(&user);
    exact.then(|| "true".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    const USER: [u8; 12] = [1, 1, 0, 0, 0, 0, 0, 5, 18, 0, 0, 0];

    fn ace(kind: u8, flags: u8, body: &[u8]) -> Vec<u8> {
        let size = ((body.len() + ACE_HEADER_BYTES) as u16).to_le_bytes();
        [&[kind, flags, size[0], size[1]], body].concat()
    }

    fn acl(entries: &[Vec<u8>]) -> Vec<u8> {
        [vec![0; ACL_HEADER_BYTES], entries.concat()].concat()
    }

    fn allowed(mask: u32) -> Vec<u8> {
        ace(0, INHERITED_ACE as u8, &[mask.to_le_bytes().as_slice(), &USER].concat())
    }

    #[test]
    fn matches_an_acl_built_by_windows() {
        let built = build_acl(&[USER.to_vec(), USER.to_vec()], FILE_ALL_ACCESS, OBJECT_INHERIT_ACE).unwrap();
        let aces = unsafe { read_aces(built.as_ptr().cast()) }.unwrap();
        assert_eq!(aces.len(), 2);
        assert!(aces.iter().all(|ace| ace.sid.as_deref() == Some(&USER) && ace.mask == FILE_ALL_ACCESS && ace.flags == OBJECT_INHERIT_ACE));
    }

    #[test]
    fn keeps_other_entry_kinds_untrusted() {
        let aces = parse_aces(&acl(&[allowed(7), ace(1, 0, &[0; 16]), ace(9, 0, &[])]), 3).unwrap();
        assert_eq!((aces[0].sid.as_deref(), aces[0].mask, aces[0].inherited()), (Some(USER.as_slice()), 7, true));
        assert!(aces[1..].iter().all(|ace| ace.sid.is_none() && ace.mask == 0));
    }

    #[test]
    fn refuses_entries_that_leave_their_bounds() {
        let mut long_sid = allowed(7);
        long_sid[ACE_SID_OFFSET + 1] = 2;
        let mut long_entry = allowed(7);
        long_entry[2] += 4;
        for entry in [ace(0, 0, &[]), ace(0, 0, &[0; 4]), long_sid, long_entry, vec![1, 0, 0, 0]] {
            assert!(parse_aces(&acl(&[entry]), 1).is_none());
        }
        assert!(parse_aces(&acl(&[allowed(7)]), 2).is_none());
        assert!(parse_aces(&[0; 4], 0).is_none());
        assert!(unsafe { read_aces(std::ptr::null()) }.is_none());
    }
}
