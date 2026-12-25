//! One private launcher-core process per desktop. The owner serializes calls and joins it on exit.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    env, fs,
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, Command, Stdio},
    sync::mpsc::{self, Receiver},
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

const DEV: &str = "gis-pack-geoai-dev";
const ALL: &str = "gis-pack-workbench-all";
const IPC: &str = "IPC_UNAVAILABLE";
const CLEANUP: &str = "CHECK_CLEANUP_LOG";
const PATHS: &str = "CHECK_LAUNCHER_PATHS";
const ENTRY_DIR: &str = "packages/gis/launcher-core/src";

/// First-run policy fields accepted from the main window. Credentials stay in the OS keyring.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InitialPolicy {
    directory: String,
    #[serde(default, deserialize_with = "selection_digest", skip_serializing_if = "Option::is_none")]
    digest: Option<String>,
    rates: BTreeMap<String, ModelRate>,
    budget_cap: Option<u64>,
}

fn is_digest(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn selection_digest<'de, D: serde::Deserializer<'de>>(input: D) -> Result<Option<String>, D::Error> {
    let value = String::deserialize(input)?;
    if !is_digest(&value) {
        return Err(serde::de::Error::custom("invalid release digest"));
    }
    Ok(Some(value))
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct ModelRate {
    context: u64,
    input: u64,
    output: u64,
}

/// The renderer cannot select a CLI, a root, a URL or the shutdown action.
#[derive(Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "kebab-case", deny_unknown_fields)]
pub enum Request {
    List {},
    Usage {},
    Configure {
        policy: InitialPolicy,
    },
    Probe {
        model: String,
        #[serde(default)]
        live: bool,
    },
    GisDoctor {
        mode: String,
    },
    Create {
        id: String,
        mode: String,
        engine: String,
        packs: Vec<String>,
    },
    Update {
        id: String,
        mode: String,
        engine: String,
        packs: Vec<String>,
    },
    Select {
        id: String,
    },
    Delete {
        id: String,
    },
    Stop {
        id: String,
    },
    Verify {
        id: String,
        #[serde(rename = "authorizeGeoaiDev")]
        grant: bool,
    },
    Start {
        id: String,
        #[serde(rename = "authorizeGeoaiDev")]
        grant: bool,
    },
}

/// Only the native host consumes the short-lived URL.
pub enum Reply {
    Data(Value),
    Open { id: String, url: String },
}

#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
enum Envelope {
    Success { result: Value },
    Failure { error: String },
}

pub struct Core {
    child: Child,
    input: Option<ChildStdin>,
    replies: Receiver<Envelope>,
    reader: Option<JoinHandle<()>>,
    closed: Option<Result<(), String>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Build {
    format: String,
    domain: String,
    files: BTreeMap<String, String>,
}

fn sha256(bytes: &[u8]) -> String {
    hex(&Sha256::digest(bytes))
}

fn hex(digest: &[u8]) -> String {
    digest.iter()
        .map(|b| format!("{b:02x}"))
        .collect()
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

fn checked_build(path: &Path, digest: Option<&str>) -> Result<PathBuf, String> {
    if !path.is_absolute() || !frozen(path)?.is_dir() {
        return Err(PATHS.into());
    }
    let trusted = path.canonicalize().map_err(|_| PATHS)?;
    verify_build(&trusted, digest)?;
    Ok(trusted)
}

fn discover_build(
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

const NODE: &str = "CHECK_LAUNCHER_NODE";

fn trusted_node(path: &Path, pin: &str) -> Result<PathBuf, String> {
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
    let mut file = fs::File::open(&canonical).map_err(|_| NODE)?;
    let mut hash = Sha256::new();
    let mut buffer = [0; 65536];
    loop {
        let n = file.read(&mut buffer).map_err(|_| NODE)?;
        if n == 0 {
            break;
        }
        hash.update(&buffer[..n]);
    }
    if hex(&hash.finalize()) != pin {
        return Err(NODE.into());
    }
    Ok(canonical)
}

impl Core {
    /// Launch only the build pinned by the desktop builder. Explicit paths never fall through.
    pub fn discover(
        config: Option<PathBuf>,
        locations: &Locations,
        root: &Path,
        digest: &str,
    ) -> Result<Self, String> {
        let trusted = discover_build(
            config,
            env::var_os("GIS_LAUNCHER_TRUSTED_DIR").map(PathBuf::from),
            locations,
            digest,
        )?;
        let node = env::var_os("GIS_LAUNCHER_NODE")
            .map(PathBuf::from)
            .or_else(|| {
                let name = if cfg!(windows) { "node.exe" } else { "node" };
                locations.sibling.as_ref().map(|dir| dir.join(name))
            })
            .ok_or(NODE)?;
        let pin = option_env!("GIS_LAUNCHER_NODE_SHA256").ok_or(NODE)?;
        Self::spawn_installed(&trusted, root, locations, &node, pin)
    }

    /// Launch an explicitly provisioned production build.
    pub fn spawn(trusted: &Path, root: &Path, digest: &str) -> Result<Self, String> {
        Self::discover(Some(trusted.into()), &Locations::default(), root, digest)
    }

    /// Start the explicit dev-test build with a test-owned Node pin.
    pub fn spawn_test(trusted: &Path, root: &Path, node: &Path, pin: &str) -> Result<Self, String> {
        let trusted = checked_build(trusted, None)?;
        Self::spawn_installed(&trusted, root, &Locations::default(), node, pin)
    }

    fn spawn_installed(
        trusted: &Path,
        root: &Path,
        locations: &Locations,
        node: &Path,
        pin: &str,
    ) -> Result<Self, String> {
        if !root.is_absolute() {
            return Err(PATHS.into());
        }
        let cli = trusted.join(ENTRY_DIR).join("cli.ts");
        let mut command = Command::new(trusted_node(node, pin)?);
        command.env_clear();
        for (key, path) in [
            ("GIS_LAUNCHER_RESOURCES", &locations.resources),
            ("GIS_LAUNCHER_SIBLING", &locations.sibling),
            ("GIS_LAUNCHER_SYSTEM_DATA", &locations.system_data),
        ] {
            if let Some(path) = path {
                command.env(key, path);
            }
        }
        if let Some(digest) = option_env!("GIS_LAUNCHER_PYTHON_SHA256") {
            command.env("GIS_LAUNCHER_PYTHON_SHA256", digest);
        }
        for name in [
            "GIS_LAUNCHER_RELEASE_DIR",
            "GIS_LAUNCHER_PYTHON",
            "PATH",
            "HOME",
            "LANG",
            "USERPROFILE",
            "SystemRoot",
            "TEMP",
            "TMP",
            "TMPDIR",
            "LOCALAPPDATA",
            "APPDATA",
            "PATHEXT",
            "ProgramFiles",
            "XDG_RUNTIME_DIR",
            "DBUS_SESSION_BUS_ADDRESS",
        ] {
            if let Some(value) = env::var_os(name) {
                command.env(name, value);
            }
        }
        // Only the native host supplies deployment settings. Core owns all instance paths.
        if let Some(digest) = env::var_os("GIS_QGIS_PROCESSING_SHA256") {
            let value = digest.to_str().ok_or("INVALID_QGIS_DIGEST")?;
            if !is_digest(value) {
                return Err("INVALID_QGIS_DIGEST".into());
            }
            command.env("GIS_QGIS_PROCESSING_SHA256", digest);
        }
        if let Some(tier) = env::var_os("GIS_SCIENTIFIC_MEMORY_TIER_GIB") {
            if tier != "6" {
                return Err("INVALID_SCIENTIFIC_MEMORY_TIER".into());
            }
            command.env("GIS_SCIENTIFIC_MEMORY_TIER_GIB", tier);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000); // CREATE_NO_WINDOW
        }
        let mut child = command
            .current_dir(trusted)
            .arg("--no-global-search-paths")
            .arg(cli)
            .arg(root)
            .arg("serve")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| PATHS)?;
        let input = child.stdin.take();
        let mut output = BufReader::new(child.stdout.take().expect("piped stdout"));
        let (send, replies) = mpsc::sync_channel(1);
        let reader = thread::spawn(move || loop {
            let mut bytes = Vec::new();
            if output
                .by_ref()
                .take(8 << 20)
                .read_until(b'\n', &mut bytes)
                .is_err()
                || bytes.last() != Some(&b'\n')
            {
                break;
            }
            let Ok(frame) = serde_json::from_slice(&bytes) else {
                break;
            };
            if send.send(frame).is_err() {
                break;
            }
        });
        Ok(Self {
            child,
            input,
            replies,
            reader: Some(reader),
            closed: None,
        })
    }

    fn exchange(&mut self, message: Value) -> Result<Value, String> {
        let mut line = message.to_string();
        if line.len() > 65536 {
            return Err("IPC_SIZE".into());
        }
        line.push('\n');
        let input = self.input.as_mut().ok_or(IPC)?;
        if input.write_all(line.as_bytes()).is_ok() {
            match self.replies.recv_timeout(Duration::from_secs(180)) {
                Ok(Envelope::Success { result }) => return Ok(result),
                Ok(Envelope::Failure { error })
                    if error.len() <= 80
                        && error.bytes().all(|b| b.is_ascii_uppercase() || b == b'_') =>
                {
                    return Err(error)
                }
                _ => {}
            }
        }
        // A late reply must never satisfy a different command.
        self.shutdown()?;
        Err(IPC.into())
    }

    /// Validate grants against persisted settings in the same serial transaction as start or verify.
    pub fn call(&mut self, request: Request) -> Result<Reply, String> {
        match &request {
            Request::Create { packs, .. } | Request::Update { packs, .. } => {
                check_packs(packs, None)?;
            }
            Request::Verify { id, grant } | Request::Start { id, grant } => {
                let list = self.exchange(json!({"action":"list"}))?;
                let row = list["instances"]
                    .as_array()
                    .ok_or(IPC)?
                    .iter()
                    .find(|item| item["id"] == id.as_str())
                    .ok_or("INVALID_INSTANCE")?;
                let packs: Vec<String> =
                    serde_json::from_value(row["packs"].clone()).map_err(|_| IPC)?;
                check_packs(&packs, Some(*grant))?;
            }
            _ => {}
        }
        let result = self.exchange(serde_json::to_value(&request).map_err(|_| IPC)?)?;
        match request {
            Request::Start { id, .. } => match workbench(&id, &result) {
                Some(url) => Ok(Reply::Open { id, url }),
                None => {
                    self.exchange(json!({"action":"stop", "id":id}))?;
                    Err("INVALID_WORKBENCH".into())
                }
            },
            Request::Verify { .. } => {
                let digest = result["digest"]
                    .as_str()
                    .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
                    .ok_or(IPC)?;
                Ok(Reply::Data(json!({"digest":digest})))
            }
            _ => Ok(Reply::Data(result)),
        }
    }

    /// Shutdown has no response frame. Exit status after core drains its hosts is authoritative.
    pub fn shutdown(&mut self) -> Result<(), String> {
        if let Some(result) = &self.closed {
            return result.clone();
        }
        if let Some(mut input) = self.input.take() {
            let _ = input.write_all(b"{\"action\":\"shutdown\"}\n");
        }
        let deadline = Instant::now() + Duration::from_secs(90);
        let result = loop {
            match self.child.try_wait() {
                Ok(Some(status)) if status.success() => break Ok(()),
                Ok(Some(_)) => break Err(CLEANUP.to_owned()),
                Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(20)),
                _ => {
                    let _ = self.child.kill();
                    let _ = self.child.wait();
                    break Err(CLEANUP.to_owned());
                }
            }
        };
        if let Some(reader) = self.reader.take() {
            while self.replies.recv().is_ok() {}
            let _ = reader.join();
        }
        self.closed = Some(result.clone());
        result
    }
}

impl Drop for Core {
    fn drop(&mut self) {
        if self.shutdown().is_err() {
            eprintln!("GIS launcher cleanup uncertain. Check instance logs before restarting.");
        }
    }
}

fn check_packs(packs: &[String], grant: Option<bool>) -> Result<(), String> {
    let dev = packs.iter().any(|id| id == DEV);
    if (dev && packs.iter().any(|id| id == ALL)) || grant.is_some_and(|flag| flag != dev) {
        return Err("DEVELOPER_GRANT_REQUIRED".into());
    }
    Ok(())
}

fn workbench(id: &str, result: &Value) -> Option<String> {
    let port = result["url"].as_str()?.strip_prefix("http://127.0.0.1:")?;
    let token = result["token"].as_str()?;
    if result["id"] != id
        || !port.bytes().all(|b| b.is_ascii_digit())
        || port.parse::<u16>().ok()? == 0
        || token.is_empty()
        || !token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return None;
    }
    Some(format!("http://127.0.0.1:{port}/?token={token}"))
}

#[cfg(test)]
mod tests {
    use super::*;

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
