use std::ffi::{CStr, CString, OsStr};
use std::fs::File;
use std::io::{self, Error};
use std::mem::size_of;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::ptr::null_mut;
use windows_sys::Win32::{
    Foundation::{LocalFree, GENERIC_READ, GENERIC_WRITE, INVALID_HANDLE_VALUE},
    Security::{
        Authorization::{
            ConvertSidToStringSidA, ConvertStringSecurityDescriptorToSecurityDescriptorA,
            SDDL_REVISION_1,
        },
        GetTokenInformation, TokenUser, SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER,
    },
    Storage::FileSystem::{
        CreateFileW, GetVolumeInformationByHandleW, CREATE_NEW, FILE_ATTRIBUTE_NORMAL,
    },
    System::{
        SystemServices::FILE_PERSISTENT_ACLS,
        Threading::{GetCurrentProcess, OpenProcessToken},
    },
};

fn user_sid() -> io::Result<String> {
    let mut token = null_mut();
    // The token handle is owned here. TokenUser returns its SID within the same aligned buffer.
    unsafe {
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
            return Err(Error::last_os_error());
        }
        let token = OwnedHandle::from_raw_handle(token);
        let mut needed = 0;
        GetTokenInformation(token.as_raw_handle(), TokenUser, null_mut(), 0, &mut needed);
        if needed == 0 {
            return Err(Error::last_os_error());
        }
        let mut info = vec![0usize; (needed as usize).div_ceil(size_of::<usize>())];
        if GetTokenInformation(
            token.as_raw_handle(),
            TokenUser,
            info.as_mut_ptr().cast(),
            needed,
            &mut needed,
        ) == 0
        {
            return Err(Error::last_os_error());
        }
        let sid = (*info.as_ptr().cast::<TOKEN_USER>()).User.Sid;
        let mut string = null_mut();
        if ConvertSidToStringSidA(sid, &mut string) == 0 {
            return Err(Error::last_os_error());
        }
        let result = CStr::from_ptr(string.cast()).to_string_lossy().into_owned();
        LocalFree(string.cast());
        Ok(result)
    }
}

pub fn new_key_file(path: &str) -> io::Result<File> {
    let mut name: Vec<u16> = OsStr::new(path).encode_wide().collect();
    if name.contains(&0) {
        return Err(Error::new(io::ErrorKind::InvalidInput, "invalid key path"));
    }
    name.push(0);
    let sid = user_sid()?;
    // Assign the user as owner and give only that SID full access, with inheritance disabled.
    let sddl = CString::new(format!("O:{sid}D:P(A;;FA;;;{sid})"))?;
    let mut descriptor = null_mut();
    unsafe {
        if ConvertStringSecurityDescriptorToSecurityDescriptorA(
            sddl.as_ptr().cast(),
            SDDL_REVISION_1,
            &mut descriptor,
            null_mut(),
        ) == 0
        {
            return Err(Error::last_os_error());
        }
        let attributes = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: descriptor,
            bInheritHandle: 0,
        };
        let handle = CreateFileW(
            name.as_ptr(),
            GENERIC_READ | GENERIC_WRITE,
            0,
            &attributes,
            CREATE_NEW,
            FILE_ATTRIBUTE_NORMAL,
            null_mut(),
        );
        let file = if handle == INVALID_HANDLE_VALUE {
            Err(Error::last_os_error())
        } else {
            Ok(File::from_raw_handle(handle))
        };
        LocalFree(descriptor);
        let file = file?;
        let mut flags = 0;
        if GetVolumeInformationByHandleW(
            file.as_raw_handle(),
            null_mut(),
            0,
            null_mut(),
            null_mut(),
            &mut flags,
            null_mut(),
            0,
        ) == 0
        {
            return Err(Error::last_os_error());
        }
        if flags & FILE_PERSISTENT_ACLS == 0 {
            return Err(Error::new(
                io::ErrorKind::PermissionDenied,
                "choose a key directory on a volume supporting persistent ACLs",
            ));
        }
        Ok(file)
    }
}
