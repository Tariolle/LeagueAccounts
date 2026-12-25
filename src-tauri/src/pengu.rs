//! Installs Pengu Loader's core in Windows and removes it. Both need
//! administrator rights: this app starts itself again with them, once, for that
//! step only. Once installed, the core is switched on and off in the user's own
//! files, which needs no permission.

use leagueaccounts::pengu::{self, Active};
use leagueaccounts::riot_client;
use std::ffi::OsStr;
use std::io;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::path::{Path, PathBuf};
use windows_sys::Win32::Foundation::{
    CloseHandle, ERROR_CANCELLED, ERROR_FILE_NOT_FOUND, ERROR_SUCCESS, ERROR_UNSUPPORTED_TYPE, HWND,
};
use windows_sys::Win32::Storage::FileSystem::{
    GetFileVersionInfoSizeW, GetFileVersionInfoW, MoveFileExW, VerQueryValueW, MOVEFILE_DELAY_UNTIL_REBOOT,
    VS_FIXEDFILEINFO,
};
use windows_sys::Win32::System::Com::CoTaskMemFree;
use windows_sys::Win32::System::Registry::{
    RegCloseKey, RegDeleteKeyValueW, RegDeleteKeyW, RegGetValueW, RegOpenKeyExW, RegQueryInfoKeyW, RegSetKeyValueW,
    HKEY, HKEY_LOCAL_MACHINE, KEY_QUERY_VALUE, REG_SZ, RRF_RT_REG_SZ,
};
use windows_sys::Win32::System::WindowsProgramming::{GetPrivateProfileStringW, WritePrivateProfileStringW};
use windows_sys::Win32::System::Threading::{GetExitCodeProcess, WaitForSingleObject, INFINITE};
use windows_sys::Win32::UI::Shell::{
    FOLDERID_ProgramFiles, SHGetKnownFolderPath, ShellExecuteExW, SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS,
    SHELLEXECUTEINFOW,
};
use windows_sys::Win32::UI::WindowsAndMessaging::SW_HIDE;

const ENTRY: &str =
    r"SOFTWARE\Microsoft\Windows NT\CurrentVersion\Image File Execution Options\LeagueClientUx.exe";
const VALUE: &str = "Debugger";
const FOLDER: &str = "LeagueAccounts Client Button";

const ENABLE: &str = "--client-button-on";
const DISABLE: &str = "--client-button-off";
const DONE: i32 = 0;
const FAILED: i32 = 20;

fn wide(text: impl AsRef<OsStr>) -> Vec<u16> {
    text.as_ref().encode_wide().chain([0]).collect()
}

fn check(status: u32) -> io::Result<()> {
    if status == ERROR_SUCCESS { Ok(()) } else { Err(io::Error::from_raw_os_error(status as i32)) }
}

/// Our folder. Asked from Windows, because the environment belongs to the user
/// and must not decide where an administrator writes.
fn own_folder() -> io::Result<PathBuf> {
    let mut path = std::ptr::null_mut();
    // SAFETY: `path` receives a string that is freed below in every case.
    unsafe {
        let result = SHGetKnownFolderPath(&FOLDERID_ProgramFiles, 0, std::ptr::null_mut(), &mut path);
        let folder = (result == 0 && !path.is_null()).then(|| {
            let length = (0..).take_while(|&at| *path.add(at) != 0).count();
            std::ffi::OsString::from_wide(std::slice::from_raw_parts(path, length))
        });
        CoTaskMemFree(path.cast());
        folder.map(|folder| PathBuf::from(folder).join(FOLDER)).ok_or_else(|| io::ErrorKind::NotFound.into())
    }
}

/// The entry's text, `None` without one. One that is not text is not Pengu's.
fn entry() -> io::Result<Option<String>> {
    let (key, value) = (wide(ENTRY), wide(VALUE));
    let mut text = [0u16; 2048];
    let mut size = size_of_val(&text) as u32;
    // SAFETY: both names end with a null, and `size` is the buffer's, in bytes.
    let status = unsafe {
        RegGetValueW(
            HKEY_LOCAL_MACHINE,
            key.as_ptr(),
            value.as_ptr(),
            RRF_RT_REG_SZ,
            std::ptr::null_mut(),
            text.as_mut_ptr().cast(),
            &mut size,
        )
    };
    match status {
        ERROR_FILE_NOT_FOUND => return Ok(None),
        ERROR_UNSUPPORTED_TYPE => return Ok(Some("?".into())),
        status => check(status)?,
    }
    let length = text.iter().position(|unit| *unit == 0).unwrap_or(text.len());
    Ok(Some(String::from_utf16_lossy(&text[..length])))
}

pub fn active() -> io::Result<Active> {
    let found = pengu::identify(entry()?.as_deref(), &own_folder()?);
    if found != Active::Nothing {
        return Ok(found);
    }
    // Pengu Loader's other activation: a link in the client's own folder.
    let link = riot_client::league_folder().and_then(|folder| std::fs::read_link(folder.join("version.dll")).ok());
    Ok(link.and_then(|core| core.parent().map(Path::to_path_buf)).map_or(Active::Nothing, Active::Pengu))
}

/// Our core is complete. Without its file the client would not start at all.
pub fn intact() -> bool {
    own_folder().is_ok_and(|folder| pengu::intact(&folder))
}

/// Our core is the one of an earlier test version.
pub fn outdated() -> bool {
    own_folder().is_ok_and(|folder| pengu::outdated(&folder))
}

/// Files of ours are in Program Files, activated or not.
pub fn present() -> bool {
    own_folder().is_ok_and(|folder| folder.exists())
}

/// Whether the client's engine is the one our core was built for. A client that
/// cannot be found is given the benefit of the doubt.
pub fn compatible() -> bool {
    riot_client::league_folder()
        .and_then(|folder| major_version(&folder.join("libcef.dll")))
        .is_none_or(|major| major == pengu::CHROMIUM)
}

fn major_version(file: &Path) -> Option<u16> {
    let (file, root) = (wide(file), wide("\\"));
    // SAFETY: the buffer has the size Windows asked for, and outlives `info`,
    // which points into it and is checked before it is read.
    unsafe {
        let size = GetFileVersionInfoSizeW(file.as_ptr(), std::ptr::null_mut());
        if size == 0 {
            return None;
        }
        let mut data = vec![0u32; size.div_ceil(4) as usize];
        let mut info: *mut VS_FIXEDFILEINFO = std::ptr::null_mut();
        let mut length = 0;
        let found = GetFileVersionInfoW(file.as_ptr(), 0, size, data.as_mut_ptr().cast()) != 0
            && VerQueryValueW(data.as_ptr().cast(), root.as_ptr(), (&mut info as *mut *mut VS_FIXEDFILEINFO).cast(), &mut length) != 0
            && !info.is_null()
            && length as usize >= size_of::<VS_FIXEDFILEINFO>();
        found.then(|| ((*info).dwFileVersionMS >> 16) as u16)
    }
}

/// Rose's folder in the user's files. The core looks for its settings there,
/// whoever installed it.
fn rose_folder() -> io::Result<PathBuf> {
    std::env::var_os("LOCALAPPDATA")
        .filter(|path| !path.is_empty())
        .map(|path| PathBuf::from(path).join("Rose"))
        .ok_or_else(|| io::ErrorKind::NotFound.into())
}

/// The plugins of Rose, when the user has it. It then manages the core itself.
pub fn rose_plugins() -> Option<PathBuf> {
    Some(rose_folder().ok()?.join("Pengu Loader").join("plugins")).filter(|plugins| plugins.is_dir())
}

const SECTION: &str = "General";
const LOADER: &str = "loaderpath";
const DISABLED: &str = "disabled";

fn setting(file: &Path, name: &str) -> String {
    let (file, section, name, none) = (wide(file), wide(SECTION), wide(name), wide(""));
    let mut text = [0u16; 2048];
    // SAFETY: the strings end with a null, and the size is the buffer's, in units.
    let length = unsafe {
        GetPrivateProfileStringW(
            section.as_ptr(),
            name.as_ptr(),
            none.as_ptr(),
            text.as_mut_ptr(),
            text.len() as u32,
            file.as_ptr(),
        )
    };
    String::from_utf16_lossy(&text[..length as usize])
}

/// Change one setting, or delete it with `None`. The others stay.
fn set(file: &Path, name: &str, value: Option<&OsStr>) -> io::Result<()> {
    let (file, section, name, value) = (wide(file), wide(SECTION), wide(name), value.map(wide));
    let value = value.as_ref().map_or(std::ptr::null(), |value| value.as_ptr());
    // SAFETY: the strings end with a null and outlive the call.
    let done = unsafe { WritePrivateProfileStringW(section.as_ptr(), name.as_ptr(), value, file.as_ptr()) };
    if done != 0 { Ok(()) } else { Err(io::Error::last_os_error()) }
}

/// Whether the core loads `loader`'s plugins when the client starts.
pub fn is_on(loader: &Path) -> bool {
    rose_folder().is_ok_and(|folder| {
        let file = folder.join("config.ini");
        loads(&file, loader) && setting(&file, DISABLED) == "0"
    })
}

fn loads(file: &Path, loader: &Path) -> bool {
    setting(file, LOADER).eq_ignore_ascii_case(&loader.to_string_lossy())
}

/// From now on, a client that starts loads the plugins of `loader`.
pub fn switch_on(loader: &Path) -> io::Result<()> {
    let folder = rose_folder()?;
    let file = folder.join("config.ini");
    std::fs::create_dir_all(&folder)?;
    if !file.exists() {
        // Windows keeps a file's encoding, and any user name fits in this one.
        let start: Vec<u8> = "\u{feff}[General]\r\n".encode_utf16().flat_map(u16::to_le_bytes).collect();
        std::fs::write(&file, start)?;
    }
    set(&file, LOADER, Some(loader.as_os_str()))?;
    set(&file, DISABLED, Some(OsStr::new("0")))
}

/// From now on, a client that starts is left alone. Never by emptying the
/// loader's path: the core then tries to delete itself, and without its file
/// the client would not start.
pub fn switch_off(loader: &Path) -> io::Result<()> {
    let file = rose_folder()?.join("config.ini");
    if loads(&file, loader) { set(&file, DISABLED, Some(OsStr::new("1"))) } else { Ok(()) }
}

/// Take our settings out again, once the core is removed.
pub fn forget(loader: &Path) -> io::Result<()> {
    let folder = rose_folder()?;
    let file = folder.join("config.ini");
    if !loads(&file, loader) {
        return Ok(());
    }
    set(&file, LOADER, None)?;
    set(&file, DISABLED, None)?;
    let empty = std::fs::read(&file)?.into_iter().filter(|byte| byte.is_ascii_graphic()).eq(*b"[General]");
    if empty {
        std::fs::remove_file(&file)?;
        for log in ["core.log", "core.log.old"] {
            let _ = std::fs::remove_file(folder.join(log));
        }
        let _ = std::fs::remove_dir(&folder);
    }
    Ok(())
}

/// Install our core. False when Windows' question was refused.
pub fn enable(window: isize) -> io::Result<bool> {
    elevate(window, ENABLE)
}

pub fn disable(window: isize) -> io::Result<bool> {
    elevate(window, DISABLE)
}

/// Run this program again as administrator and wait for it.
fn elevate(window: isize, arguments: &str) -> io::Result<bool> {
    let (verb, file, arguments) = (wide("runas"), wide(std::env::current_exe()?), wide(arguments));
    let mut code = FAILED as u32;
    // SAFETY: the strings outlive the call, and the process handle it returns is
    // checked, waited for and closed here.
    unsafe {
        let mut info: SHELLEXECUTEINFOW = std::mem::zeroed();
        info.cbSize = size_of::<SHELLEXECUTEINFOW>() as u32;
        info.fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC;
        info.hwnd = window as HWND;
        info.lpVerb = verb.as_ptr();
        info.lpFile = file.as_ptr();
        info.lpParameters = arguments.as_ptr();
        info.nShow = SW_HIDE;
        if ShellExecuteExW(&mut info) == 0 {
            let error = io::Error::last_os_error();
            return if error.raw_os_error() == Some(ERROR_CANCELLED as i32) { Ok(false) } else { Err(error) };
        }
        if info.hProcess.is_null() {
            return Err(io::ErrorKind::Other.into());
        }
        WaitForSingleObject(info.hProcess, INFINITE);
        GetExitCodeProcess(info.hProcess, &mut code);
        CloseHandle(info.hProcess);
    }
    if code as i32 == DONE { Ok(true) } else { Err(io::Error::other(format!("exit code {code}"))) }
}

/// The administrator's part, when this process was started for it.
pub fn run_elevated_step() -> Option<i32> {
    let step = std::env::args_os().nth(1)?;
    let result = if step == ENABLE {
        turn_on()
    } else if step == DISABLE {
        turn_off()
    } else {
        return None;
    };
    Some(if result.is_ok() { DONE } else { FAILED })
}

fn turn_on() -> io::Result<()> {
    let folder = own_folder()?;
    // Never replace another tool's entry.
    if !matches!(pengu::identify(entry()?.as_deref(), &folder), Active::Nothing | Active::Own) {
        return Err(io::ErrorKind::AlreadyExists.into());
    }
    let written = pengu::write_files(&folder).and_then(|aside| {
        delete_at_restart(&aside);
        let text = wide(pengu::activation(&folder));
        let (key, value) = (wide(ENTRY), wide(VALUE));
        // SAFETY: the strings end with a null and the size is the text's, in bytes.
        check(unsafe {
            RegSetKeyValueW(
                HKEY_LOCAL_MACHINE,
                key.as_ptr(),
                value.as_ptr(),
                REG_SZ,
                text.as_ptr().cast(),
                size_of_val(text.as_slice()) as u32,
            )
        })
    });
    if written.is_err() {
        let _ = turn_off();
    }
    written
}

/// The entry goes first: it must never name a file that is gone.
fn turn_off() -> io::Result<()> {
    let folder = own_folder()?;
    if pengu::identify(entry()?.as_deref(), &folder) == Active::Own {
        let (key, value) = (wide(ENTRY), wide(VALUE));
        // SAFETY: both names end with a null.
        check(unsafe { RegDeleteKeyValueW(HKEY_LOCAL_MACHINE, key.as_ptr(), value.as_ptr()) })?;
        remove_empty_key(&key);
    }
    delete_at_restart(&pengu::remove_files(&folder)?);
    Ok(())
}

/// The key may hold other settings of the client, which stay.
fn remove_empty_key(key: &[u16]) {
    let mut handle: HKEY = std::ptr::null_mut();
    let (mut keys, mut values) = (1, 1);
    let none = std::ptr::null_mut::<u32>;
    // SAFETY: `key` ends with a null; the handle is closed before the deletion.
    unsafe {
        if RegOpenKeyExW(HKEY_LOCAL_MACHINE, key.as_ptr(), 0, KEY_QUERY_VALUE, &mut handle) != ERROR_SUCCESS {
            return;
        }
        let status = RegQueryInfoKeyW(
            handle,
            std::ptr::null_mut(),
            none(),
            std::ptr::null_mut(),
            &mut keys,
            none(),
            none(),
            &mut values,
            none(),
            none(),
            none(),
            std::ptr::null_mut(),
        );
        RegCloseKey(handle);
        if status == ERROR_SUCCESS && keys == 0 && values == 0 {
            RegDeleteKeyW(HKEY_LOCAL_MACHINE, key.as_ptr());
        }
    }
}

/// For files a running client still uses. The folder goes only if it is empty.
fn delete_at_restart(paths: &[PathBuf]) {
    for path in paths {
        let path = wide(path);
        // SAFETY: a path that ends with a null, and no destination.
        unsafe { MoveFileExW(path.as_ptr(), std::ptr::null(), MOVEFILE_DELAY_UNTIL_REBOOT) };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // One test: the settings' folder comes from the environment.
    #[test]
    fn switches_the_core_in_the_users_files() {
        let root = tempfile::tempdir().unwrap();
        std::env::set_var("LOCALAPPDATA", root.path());
        let file = root.path().join("Rose").join("config.ini");
        let loader = root.path().join("Éloïse 李").join("client-button");

        assert!(!is_on(&loader));
        switch_off(&loader).unwrap();
        assert!(!file.exists());
        switch_on(&loader).unwrap();
        assert!(is_on(&loader));
        switch_off(&loader).unwrap();
        assert!(!is_on(&loader));
        // The path stays: without one the core deletes itself.
        assert_eq!(setting(&file, LOADER), loader.to_string_lossy());
        forget(&loader).unwrap();
        assert!(!file.parent().unwrap().exists());

        // Rose's own settings are not ours to change, and its others stay.
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, "[General]\r\nleaguepath=C:\\lol\r\ndisabled=0\r\nloaderpath=C:\\Rose\r\n").unwrap();
        switch_off(&loader).unwrap();
        forget(&loader).unwrap();
        assert_eq!((setting(&file, LOADER), setting(&file, DISABLED)), ("C:\\Rose".into(), "0".into()));
        let plain = Path::new(r"C:\Users\x\client-button");
        switch_on(plain).unwrap();
        forget(plain).unwrap();
        assert_eq!(setting(&file, "leaguepath"), r"C:\lol");
        assert_eq!(setting(&file, LOADER), "");

        assert_eq!(rose_plugins(), None);
        let plugins = root.path().join("Rose").join("Pengu Loader").join("plugins");
        std::fs::create_dir_all(&plugins).unwrap();
        assert_eq!(rose_plugins(), Some(plugins));
    }
}
