use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs,
    io::{self, Read},
    path::{Path, PathBuf},
};

pub(super) const PATHS: &str = "CHECK_LAUNCHER_PATHS";
pub(super) const ENTRY_DIR: &str = "packages/gis/launcher-core/src";
pub(super) const NODE: &str = "CHECK_LAUNCHER_NODE";

pub(super) fn is_digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Build {
    format: String,
    domain: String,
    files: BTreeMap<String, String>,
}

pub(super) fn sha256(bytes: &[u8]) -> String {
    hex(&Sha256::digest(bytes))
}

fn hex(digest: &[u8]) -> String {
    digest.iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

pub(super) fn file_sha256(path: &Path) -> io::Result<String> {
    let mut file = fs::File::open(path)?;
    let mut hash = Sha256::new();
    let mut buffer = [0; 65536];
    loop {
        let n = file.read(&mut buffer)?;
        if n == 0 {
            break;
        }
        hash.update(&buffer[..n]);
    }
    Ok(hex(&hash.finalize()))
}

fn frozen(path: &Path) -> Result<fs::Metadata, String> {
    let info = fs::symlink_metadata(path).map_err(|_| PATHS)?;
    if !(info.is_file() || info.is_dir()) || !info.permissions().readonly() {
        return Err(PATHS.into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let expected = if info.is_dir() { 0o500 } else { 0o400 };
        if info.mode() & 0o7777 != expected || (info.is_file() && info.nlink() != 1) {
            return Err(PATHS.into());
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if info.file_attributes() & 0x400 != 0 {
            return Err(PATHS.into());
        }
    }
    Ok(info)
}

fn verify_tree(
    dir: &Path,
    prefix: &str,
    files: &mut BTreeMap<String, String>,
) -> Result<(), String> {
    for item in fs::read_dir(dir).map_err(|_| PATHS)? {
        let item = item.map_err(|_| PATHS)?;
        let name = item.file_name().into_string().map_err(|_| PATHS)?;
        let key = format!("{prefix}{name}");
        let path = item.path();
        if frozen(&path)?.is_dir() {
            let child = format!("{key}/");
            if !files.keys().any(|entry| entry.starts_with(&child)) {
                return Err(PATHS.into());
            }
            verify_tree(&path, &child, files)?;
        } else if key != "launcher.json" {
            let expected = files.remove(&key).ok_or(PATHS)?;
            let data = fs::read(path).map_err(|_| PATHS)?;
            if sha256(&data) != expected {
                return Err(PATHS.into());
            }
        }
    }
    Ok(())
}

fn verify_build(trusted: &Path, digest: Option<&str>) -> Result<(), String> {
    if !frozen(trusted)?.is_dir() {
        return Err(PATHS.into());
    }
    let seal = trusted.join("launcher.json");
    if frozen(&seal)?.len() > 65536 {
        return Err(PATHS.into());
    }
    let data = fs::read(seal).map_err(|_| PATHS)?;
    if digest.is_some_and(|pin| pin != sha256(&data)) {
        return Err(PATHS.into());
    }
    let mut build: Build = serde_json::from_slice(&data).map_err(|_| PATHS)?;
    let test = digest.is_none();
    if build.format != "gis-launcher.v1"
        || build.domain != (if test { "dev-test" } else { "release" })
        || build
            .files
            .contains_key(&format!("{ENTRY_DIR}/test-launcher.ts"))
            != test
        || !build.files.contains_key(&format!("{ENTRY_DIR}/cli.ts"))
        || !build.files.contains_key(&format!("{ENTRY_DIR}/index.ts"))
        || !build
            .files
            .contains_key("node_modules/@deepseek-ai/dsh-gis-sandbox-runner/hardware.mjs")
        || !build
            .files
            .contains_key("packages/gis/sandbox-runner/hardware/release-spki.txt")
    {
        return Err(PATHS.into());
    }
    verify_tree(trusted, "", &mut build.files)?;
    if !build.files.is_empty() {
        return Err(PATHS.into());
    }
    Ok(())
}

/// Native installation roots. Builds and signed releases occupy separate subdirectories.
#[derive(Default)]
pub struct Locations {
    pub resources: Option<PathBuf>,
    pub sibling: Option<PathBuf>,
    pub system_data: Option<PathBuf>,
}

pub(super) fn checked_build(path: &Path, digest: Option<&str>) -> Result<PathBuf, String> {
    if !path.is_absolute() || !frozen(path)?.is_dir() {
        return Err(PATHS.into());
    }
    let trusted = path.canonicalize().map_err(|_| PATHS)?;
    verify_build(&trusted, digest)?;
    Ok(trusted)
}

pub(super) fn discover_build(
    config: Option<PathBuf>,
    environment: Option<PathBuf>,
    locations: &Locations,
    digest: &str,
) -> Result<PathBuf, String> {
    if let Some(path) = config.or(environment) {
        return checked_build(&path, Some(digest));
    }
    [&locations.resources, &locations.sibling, &locations.system_data]
        .into_iter()
        .flatten()
        .find_map(|base| checked_build(&base.join("trusted"), Some(digest)).ok())
        .ok_or_else(|| PATHS.to_owned())
}

pub(super) fn trusted_node(path: &Path, pin: &str) -> Result<PathBuf, String> {
    if !path.is_absolute() || !is_digest(pin) {
        return Err(NODE.into());
    }
    let info = fs::symlink_metadata(path).map_err(|_| NODE)?;
    if !info.is_file() {
        return Err(NODE.into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if info.mode() & 0o111 == 0 || info.mode() & 0o6022 != 0 {
            return Err(NODE.into());
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if info.file_attributes() & 0x400 != 0 || path.extension() != Some("exe".as_ref()) {
            return Err(NODE.into());
        }
    }
    let canonical = path.canonicalize().map_err(|_| NODE)?;
    if file_sha256(&canonical).map_err(|_| NODE)? != pin {
        return Err(NODE.into());
    }
    Ok(canonical)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[cfg(unix)]
    #[test]
    fn trusted_build_priority_and_exclusive_overrides() {
        use std::os::unix::fs::PermissionsExt;
        let scratch = tempfile::tempdir().unwrap();
        let base = scratch.path().canonicalize().unwrap();
        let bases = ["resources", "sibling", "system"].map(|name| base.join(name));
        let locations = Locations {
            resources: Some(bases[0].clone()),
            sibling: Some(bases[1].clone()),
            system_data: Some(bases[2].clone()),
        };
        let files = [
            "packages/gis/launcher-core/src/cli.ts",
            "packages/gis/launcher-core/src/index.ts",
            "node_modules/@deepseek-ai/dsh-gis-sandbox-runner/hardware.mjs",
            "packages/gis/sandbox-runner/hardware/release-spki.txt",
        ];
        let entries: BTreeMap<_, _> = files.iter().map(|name| (name, sha256(b"fixture"))).collect();
        let seal = json!({"format":"gis-launcher.v1","domain":"release","files":entries}).to_string();
        let pin = sha256(seal.as_bytes());
        let find = |config, env| discover_build(config, env, &locations, &pin);
        assert_eq!(find(None, None).unwrap_err(), PATHS);
        let mut directories = Vec::new();
        for dir in bases.iter().rev() {
            let trusted = dir.join("trusted");
            for name in files {
                let path = trusted.join(name);
                fs::create_dir_all(path.parent().unwrap()).unwrap();
                fs::write(&path, b"fixture").unwrap();
                fs::set_permissions(&path, fs::Permissions::from_mode(0o400)).unwrap();
                for parent in path.ancestors().skip(1).take_while(|p| *p != dir) {
                    directories.push(parent.to_owned());
                }
            }
            let descriptor = trusted.join("launcher.json");
            fs::write(&descriptor, &seal).unwrap();
            fs::set_permissions(descriptor, fs::Permissions::from_mode(0o400)).unwrap();
            for path in &directories {
                fs::set_permissions(path, fs::Permissions::from_mode(0o500)).unwrap();
            }
            assert_eq!(find(None, None).unwrap(), trusted);
        }
        let sibling = bases[1].join("trusted");
        let system = bases[2].join("trusted");
        assert_eq!(find(None, Some(system.clone())).unwrap(), system);
        assert_eq!(find(Some(sibling.clone()), Some(system.clone())).unwrap(), sibling);
        for bad in [PathBuf::new(), base.join("missing"), base.clone()] {
            assert_eq!(find(Some(bad.clone()), Some(system.clone())).unwrap_err(), PATHS);
            assert_eq!(find(None, Some(bad)).unwrap_err(), PATHS);
        }
        assert_eq!(discover_build(None, None, &locations, "wrong").unwrap_err(), PATHS);
        for path in directories {
            fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
        }
    }

    #[test]
    fn node_requires_an_absolute_executable_and_independent_pin() {
        let scratch = tempfile::tempdir().unwrap();
        let path = scratch.path().join("node.exe");
        let pin = sha256(b"pinned");
        assert_eq!(trusted_node(Path::new("node"), &pin).unwrap_err(), NODE);
        assert_eq!(trusted_node(&path, &pin).unwrap_err(), NODE);
        assert_eq!(trusted_node(scratch.path(), &pin).unwrap_err(), NODE);
        fs::write(&path, b"pinned").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::{symlink, PermissionsExt};
            assert_eq!(trusted_node(&path, &pin).unwrap_err(), NODE);
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
            let link = scratch.path().join("link");
            symlink(&path, &link).unwrap();
            assert_eq!(trusted_node(&link, &pin).unwrap_err(), NODE);
        }
        assert_eq!(trusted_node(&path, &pin).unwrap(), path.canonicalize().unwrap());
        assert_eq!(trusted_node(&path, "").unwrap_err(), NODE);
        fs::write(&path, b"replaced").unwrap();
        assert_eq!(trusted_node(&path, &pin).unwrap_err(), NODE);
    }
}
