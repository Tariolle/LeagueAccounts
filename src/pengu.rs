//! The Pengu Loader core this app brings along, and the files it needs.
//!
//! Pengu Loader (MIT, <https://github.com/PenguLoader/PenguLoader>) runs
//! plugins inside the League client. The core is the one of Rose (MIT,
//! <https://github.com/Alban1911/Rose>): it reads a switch in the user's own
//! files each time the client starts, so it works only while this app runs,
//! without asking for administrator rights again. Windows starts it instead of the client's
//! interface, through an "Image File Execution Options" entry for
//! `LeagueClientUx.exe`, and it then starts that interface itself: this is Pengu
//! Loader's own activation, unchanged. The entry is machine-wide, so the library
//! it names is kept in a folder only administrators can write to.
//!
//! This module holds what does not depend on Windows; the desktop app writes
//! the entry.

use sha2::{Digest, Sha256};
use std::io;
use std::path::{Path, PathBuf};

/// `core.dll` of Rose, made from Pengu Loader 1.1.6 and signed by Rose's author.
const CORE: &[u8] = include_bytes!("../vendor/pengu-loader/core.dll");
const CORE_SHA256: &str = "280c894f800d4c00ae2363ccf2f55e63456cd6de67341aa7b2709c737487679a";
/// The one of earlier test versions: Pengu Loader's own, always on.
const PREVIOUS_SHA256: &str = "d56fcf8f182dd5d392214eb989869c53e6cb7e0bc2a2d111ea0a3b9d3c0a506f";
const LICENSE: &str = concat!(
    "Pengu Loader\n\n",
    include_str!("../vendor/pengu-loader/LICENSE"),
    "\n\nRose\n\n",
    include_str!("../vendor/pengu-loader/LICENSE-ROSE"),
);
const CORE_NAME: &str = "core.dll";
const CONFIG_NAME: &str = "config";
const LICENSE_NAME: &str = "LICENSE.txt";

/// The Chromium version that core was built for. With another one it only shows
/// an error each time the client starts.
pub const CHROMIUM: u16 = 108;

/// What Windows runs in place of the client's interface.
pub fn activation(folder: &Path) -> String {
    format!("rundll32 \"{}\", #6000 ", folder.join(CORE_NAME).display())
}

/// Whose activation is in place.
#[derive(Debug, PartialEq, Eq)]
pub enum Active {
    Nothing,
    /// The core this app installed.
    Own,
    /// The user's own Pengu Loader, in this folder.
    Pengu(PathBuf),
    /// Some other tool.
    Other,
}

pub fn identify(entry: Option<&str>, own: &Path) -> Active {
    let Some(entry) = entry.map(str::trim).filter(|entry| !entry.is_empty()) else { return Active::Nothing };
    if entry.eq_ignore_ascii_case(activation(own).trim()) {
        return Active::Own;
    }
    let library = entry
        .get(..8)
        .filter(|program| program.eq_ignore_ascii_case("rundll32"))
        .and_then(|_| entry.split('"').nth(1));
    match library.and_then(|library| library.rsplit_once(['\\', '/'])) {
        Some((folder, name)) if name.eq_ignore_ascii_case(CORE_NAME) => Active::Pengu(folder.into()),
        _ => Active::Other,
    }
}

/// Where the Pengu Loader in `folder` looks for plugins.
pub fn plugins_of(folder: &Path) -> PathBuf {
    std::fs::read_to_string(folder.join(CONFIG_NAME))
        .ok()
        .and_then(|config| {
            config.lines().find_map(|line| {
                let (key, value) = line.split_once('=')?;
                (key.trim() == "plugins_dir" && !value.trim().is_empty()).then(|| folder.join(value.trim()))
            })
        })
        .unwrap_or_else(|| folder.join("plugins"))
}

/// Prepare the folder our core loads from, in the user's files: only our
/// plugins, and no change to the client itself. Returns the plugins folder.
pub fn write_loader_folder(folder: &Path) -> io::Result<PathBuf> {
    let plugins = plugins_of(folder);
    std::fs::create_dir_all(&plugins)?;
    std::fs::write(folder.join(CONFIG_NAME), "OptimizeClient=false\n")?;
    Ok(plugins)
}

/// Undo `write_loader_folder`. What someone else put there stays.
pub fn remove_loader_folder(folder: &Path) {
    let _ = std::fs::remove_file(folder.join(CONFIG_NAME));
    let _ = std::fs::remove_dir(folder.join("plugins"));
    let _ = std::fs::remove_dir(folder);
}

/// The installed core is there, and is the one this app brings.
pub fn intact(folder: &Path) -> bool {
    std::fs::read(folder.join(CORE_NAME)).is_ok_and(|core| core == CORE)
}

/// The installed core is the one of an earlier test version. It still works.
pub fn outdated(folder: &Path) -> bool {
    std::fs::read(folder.join(CORE_NAME)).is_ok_and(|core| format!("{:x}", Sha256::digest(core)) == PREVIOUS_SHA256)
}

/// Write the core. A running client keeps an older core open,
/// so that one is moved aside and returned, to delete later.
pub fn write_files(folder: &Path) -> io::Result<Vec<PathBuf>> {
    if format!("{:x}", Sha256::digest(CORE)) != CORE_SHA256 {
        return Err(io::ErrorKind::InvalidData.into());
    }
    std::fs::create_dir_all(folder)?;
    std::fs::write(folder.join(LICENSE_NAME), LICENSE)?;
    // Earlier test versions kept their settings here.
    let mut aside = Vec::from_iter(discard(&folder.join(CONFIG_NAME))?);
    if !intact(folder) {
        aside.extend(discard(&folder.join(CORE_NAME))?);
        std::fs::write(folder.join(CORE_NAME), CORE)?;
    }
    Ok(aside)
}

/// Remove what `write_files` wrote. Returns what a running client still uses.
pub fn remove_files(folder: &Path) -> io::Result<Vec<PathBuf>> {
    let mut left = Vec::new();
    for name in [CORE_NAME, CONFIG_NAME, LICENSE_NAME] {
        left.extend(discard(&folder.join(name))?);
    }
    for entry in std::fs::read_dir(folder).into_iter().flatten().flatten() {
        let path = entry.path();
        if is_aside(&path) && !left.contains(&path) && std::fs::remove_file(&path).is_err() {
            left.push(path);
        }
    }
    // Only when nothing else is in there.
    if std::fs::remove_dir(folder).is_err() && folder.exists() {
        left.push(folder.to_path_buf());
    }
    Ok(left)
}

fn is_aside(path: &Path) -> bool {
    path.extension().is_some_and(|extension| extension == "old")
}

/// Delete a file. Windows can rename a library in use, but not delete it: it is
/// never left under its own name, where a later installation would expect it.
fn discard(file: &Path) -> io::Result<Option<PathBuf>> {
    match std::fs::remove_file(file) {
        Ok(()) => return Ok(None),
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(_) => {}
    }
    let mut number = 1;
    let aside = loop {
        let path = file.with_extension(format!("{number}.old"));
        if !path.exists() {
            break path;
        }
        number += 1;
    };
    std::fs::rename(file, &aside)?;
    Ok(Some(aside))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_core_is_the_pinned_one() {
        assert_eq!(format!("{:x}", Sha256::digest(CORE)), CORE_SHA256);
    }

    #[test]
    fn recognizes_whose_activation_it_is() {
        let own = Path::new(r"C:\Program Files\LeagueAccounts Client Button");
        let ours = activation(own);
        assert_eq!(identify(None, own), Active::Nothing);
        assert_eq!(identify(Some("  "), own), Active::Nothing);
        assert_eq!(identify(Some(&ours), own), Active::Own);
        assert_eq!(identify(Some(ours.to_uppercase().trim()), own), Active::Own);
        assert_eq!(
            identify(Some(r#"rundll32 "D:\Pengu Loader\core.dll", #6000 "#), own),
            Active::Pengu(r"D:\Pengu Loader".into())
        );
        for other in [r"C:\Tools\windbg.exe", r#"rundll32 "C:\x\other.dll", #1"#, r#"é"C:\x\core.dll""#, "rundll32"] {
            assert_eq!(identify(Some(other), own), Active::Other, "{other}");
        }
    }

    #[test]
    fn finds_the_plugins_of_an_existing_pengu_loader() {
        let folder = tempfile::tempdir().unwrap();
        assert_eq!(plugins_of(folder.path()), folder.path().join("plugins"));
        std::fs::write(folder.path().join("config"), "OptimizeClient=1\nplugins_dir = mine \n").unwrap();
        assert_eq!(plugins_of(folder.path()), folder.path().join("mine"));
    }

    #[test]
    fn installs_repairs_and_removes_everything() {
        let root = tempfile::tempdir().unwrap();
        let folder = root.path().join("button");
        assert!(!intact(&folder));
        assert!(write_files(&folder).unwrap().is_empty());
        assert!(intact(&folder));
        assert!(!outdated(&folder));
        std::fs::write(folder.join("core.dll"), "damaged").unwrap();
        assert!(!intact(&folder));
        write_files(&folder).unwrap();
        assert!(intact(&folder));
        // Left over from an earlier removal while the client was open.
        std::fs::write(folder.join("core.1.old"), "").unwrap();
        assert!(remove_files(&folder).unwrap().is_empty());
        assert!(!folder.exists());
        assert!(remove_files(&folder).unwrap().is_empty());
    }

    #[test]
    fn prepares_and_removes_the_loader_folder() {
        let root = tempfile::tempdir().unwrap();
        let folder = root.path().join("Éloïse");
        let plugins = write_loader_folder(&folder).unwrap();
        assert_eq!(plugins, folder.join("plugins"));
        assert_eq!(write_loader_folder(&folder).unwrap(), plugins);
        std::fs::write(plugins.join("mine.js"), "").unwrap();
        remove_loader_folder(&folder);
        assert!(plugins.join("mine.js").exists());
        std::fs::remove_file(plugins.join("mine.js")).unwrap();
        remove_loader_folder(&folder);
        assert!(!folder.exists());
    }
}
