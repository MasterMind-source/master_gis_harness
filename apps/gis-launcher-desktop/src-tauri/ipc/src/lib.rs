//! One private launcher-core process per desktop. The owner serializes calls and joins it on exit.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    env, fs,
    io::{BufRead, BufReader, Read, Write},
    path::Path,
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
    rates: BTreeMap<String, ModelRate>,
    budget_cap: Option<u64>,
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
    Sha256::digest(bytes)
        .iter()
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

impl Core {
    /// Launch only the release whose descriptor digest was pinned by the desktop builder.
    pub fn spawn(trusted: &Path, root: &Path, digest: &str) -> Result<Self, String> {
        Self::spawn_installed(trusted, root, Some(digest))
    }

    /// Start the explicit dev-test build for IPC tests.
    pub fn spawn_test(trusted: &Path, root: &Path) -> Result<Self, String> {
        Self::spawn_installed(trusted, root, None)
    }

    fn spawn_installed(trusted: &Path, root: &Path, digest: Option<&str>) -> Result<Self, String> {
        if !root.is_absolute() || !trusted.is_absolute() {
            return Err(PATHS.into());
        }
        if !frozen(trusted)?.is_dir() {
            return Err(PATHS.into());
        }
        let trusted = trusted.canonicalize().map_err(|_| PATHS)?;
        verify_build(&trusted, digest)?;
        let cli = trusted.join(ENTRY_DIR).join("cli.ts");
        let mut command = Command::new("node");
        command.env_clear();
        for name in [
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
            if value.len() != 64
                || !value.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            {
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
            .current_dir(&trusted)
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
