//! One private launcher-core process per desktop. The owner serializes calls and joins it on exit.
//!
//! Set `GIS_LAUNCHER_PYTHON_MANIFEST_SHA256` when compiling to the digest printed by
//! `sign.mjs python-manifest`. Deploy the matching `python/` and `python-runtime.json` together.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{btree_map::Entry, hash_map::RandomState, BTreeMap},
    env, fs,
    hash::BuildHasher,
    io::{self, BufRead, BufReader, Read, Write},
    net::{Ipv4Addr, SocketAddr, TcpStream},
    path::{Component, Path, PathBuf},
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
const MAX_CANDIDATES: usize = 256;
const CREDENTIAL: &str = "CHECK_NATIVE_CREDENTIAL";

/// First-run policy fields accepted from the main window. Credentials stay in the OS keyring.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InitialPolicy {
    candidate_id: String,
    rates: BTreeMap<String, ModelRate>,
    budget_cap: Option<u64>,
}

fn is_digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct ModelRate {
    context: u64,
    input: u64,
    output: u64,
}

/// CAS updates the four launcher tunables and retains the saved tariffs and budget.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PolicyPatch {
    #[serde(skip_serializing_if = "Option::is_none")]
    probe_timeout_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    startup_timeout_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    concurrency: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    min_bytes: Option<u64>,
}

/// The renderer cannot select a CLI, a root, a URL or the shutdown action.
#[derive(Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "kebab-case", deny_unknown_fields)]
pub enum Request {
    List {},
    Status {},
    Usage {},
    CredentialStatus {},
    InitCredential {},
    Configure {
        policy: InitialPolicy,
    },
    GetPolicy {},
    UpdatePolicy {
        #[serde(rename = "expectedRevision")]
        expected_revision: String,
        policy: PolicyPatch,
    },
    PreviewPackSwitch {
        id: String,
        packs: Vec<String>,
        #[serde(rename = "authorizeGeoaiDev", default)]
        grant: bool,
    },
    SwitchPacks {
        id: String,
        packs: Vec<String>,
        #[serde(rename = "authorizeGeoaiDev", default)]
        grant: bool,
    },
    OperationStatus {
        #[serde(rename = "operationId")]
        operation_id: String,
    },
    Probe {
        model: String,
        #[serde(default)]
        live: bool,
    },
    GisDoctor {
        mode: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        engine: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        packs: Option<Vec<String>>,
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

/// Only the native host consumes a workbench launch grant.
pub enum Reply {
    Data(Value),
    Open { id: String, grant: WorkbenchGrant },
    Reload {
        id: String,
        grant: WorkbenchGrant,
        status: Value,
    },
}

/// Validated loopback address and launch token received on the private launcher pipe.
pub struct WorkbenchGrant {
    port: u16,
    token: String,
}

impl WorkbenchGrant {
    /// Exchange the launch token for the browser's session cookie before loading any page.
    /// The returned URL has no credential and the cookie header is for the native cookie store.
    pub fn authorize(self) -> Result<(String, String), String> {
        const INVALID: &str = "INVALID_WORKBENCH";
        let endpoint = SocketAddr::from((Ipv4Addr::LOCALHOST, self.port));
        let timeout = Duration::from_secs(5);
        let mut socket = TcpStream::connect_timeout(&endpoint, timeout).map_err(|_| INVALID)?;
        socket
            .set_write_timeout(Some(timeout))
            .map_err(|_| INVALID)?;
        write!(
            socket,
            "GET /?token={} HTTP/1.1\r\nHost: {endpoint}\r\nConnection: close\r\n\r\n",
            self.token
        )
        .map_err(|_| INVALID)?;
        let deadline = Instant::now() + timeout;
        let mut headers = Vec::new();
        let mut buffer = [0; 1024];
        while headers.len() < 8192 {
            let remaining = deadline
                .checked_duration_since(Instant::now())
                .ok_or(INVALID)?;
            socket
                .set_read_timeout(Some(remaining))
                .map_err(|_| INVALID)?;
            let count = socket.read(&mut buffer).map_err(|_| INVALID)?;
            if count == 0 {
                break;
            }
            headers.extend_from_slice(&buffer[..count]);
            let Some(end) = headers.windows(4).position(|bytes| bytes == b"\r\n\r\n") else {
                continue;
            };
            if end >= 8192 {
                break;
            }
            let header = std::str::from_utf8(&headers[..end]).map_err(|_| INVALID)?;
            let mut lines = header.split("\r\n");
            let mut status = lines.next().ok_or(INVALID)?.split_ascii_whitespace();
            if status.next() != Some("HTTP/1.1") || status.next() != Some("303") {
                break;
            }
            let mut cookie = None;
            let mut redirect = None;
            for line in lines {
                let (name, value) = line.split_once(':').ok_or(INVALID)?;
                let value = value.trim();
                if name.eq_ignore_ascii_case("location") && redirect.replace(value).is_some()
                    || name.eq_ignore_ascii_case("set-cookie") && cookie.replace(value).is_some()
                {
                    return Err(INVALID.into());
                }
            }
            if redirect == Some("./") {
                return Ok((
                    format!("http://{endpoint}/"),
                    cookie.ok_or(INVALID)?.to_owned(),
                ));
            }
            break;
        }
        Err(INVALID.into())
    }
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
    candidates: Candidates,
}

#[derive(Deserialize, PartialEq)]
struct ReleaseCandidate {
    directory: String,
    digest: String,
    version: Option<String>,
    source: ReleaseSource,
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
enum ReleaseSource {
    Directory,
    Environment,
    Resources,
    Sibling,
    SystemData,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct PackOption {
    id: String,
    kind: PackKind,
    requires_separate_authorization: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
enum PackKind {
    Core,
    Extension,
    Flagship,
    Scenario,
    Alias,
}

#[derive(Default)]
struct Candidates {
    active: BTreeMap<String, ReleaseCandidate>,
    ids: RandomState,
    sequence: u64,
}

impl Candidates {
    fn project(&mut self, mut result: Value) -> Result<Value, String> {
        let previous = std::mem::take(&mut self.active);
        let fields = result.as_object_mut().ok_or(IPC)?;
        let rows = fields
            .remove("releaseCandidates")
            .unwrap_or_else(|| json!([]));
        let rows = rows
            .as_array()
            .filter(|rows| rows.len() <= MAX_CANDIDATES)
            .ok_or(IPC)?;
        let mut active = BTreeMap::new();
        let mut releases = Vec::with_capacity(rows.len());
        for row in rows {
            let release: ReleaseCandidate = serde_json::from_value(row.clone()).map_err(|_| IPC)?;
            if !is_digest(&release.digest)
                || !Path::new(&release.directory).is_absolute()
                || release.version.as_ref().is_some_and(|label| {
                    label.len() > 80
                        || !label.as_bytes().first().is_some_and(u8::is_ascii_digit)
                        || !label
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b".+-".contains(&b))
                })
            {
                return Err(IPC.into());
            }
            let id = match previous.iter().find(|(_, existing)| **existing == release) {
                Some((id, _)) => id.clone(),
                None => {
                    self.sequence = self.sequence.checked_add(1).ok_or(IPC)?;
                    format!(
                        "release-{:016x}-{:x}",
                        self.ids.hash_one(self.sequence),
                        self.sequence
                    )
                }
            };
            releases.push(json!({
                "candidateId": id, "digest": release.digest,
                "version": release.version, "source": release.source
            }));
            active.insert(id, release);
        }
        let options: Vec<PackOption> =
            serde_json::from_value(fields.remove("packOptions").unwrap_or_else(|| json!([])))
                .map_err(|_| IPC)?;
        if options.iter().any(|option| !is_pack_id(&option.id)) {
            return Err(IPC.into());
        }
        fields.retain(|key, _| STATUS_FIELDS.contains(&key.as_str()));
        fields.insert("releaseCandidates".into(), json!(releases));
        fields.insert("packOptions".into(), json!(options));
        self.active = active;
        Ok(result)
    }
}

const STATUS_FIELDS: &[&str] = &["selected", "instances", "running", "cleanupFailed", "usage"];

fn is_pack_id(id: &str) -> bool {
    id.strip_prefix("gis-pack-").is_some_and(|suffix| {
        (1..=80).contains(&suffix.len())
            && suffix
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    })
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

fn file_sha256(path: &Path) -> io::Result<String> {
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
    if file_sha256(&canonical).map_err(|_| NODE)? != pin {
        return Err(NODE.into());
    }
    Ok(canonical)
}

const PYTHON: &str = "CHECK_LAUNCHER_PYTHON";
const PYTHON_OVERRIDES: &[&str] = &[
    "GIS_HOST_PYTHON",
    "GIS_LAUNCHER_PYTHON",
    "GIS_LAUNCHER_PYTHON_SHA256",
    "PYTHONHOME",
    "PYTHONPATH",
    "PYTHONPLATLIBDIR",
    "PYTHONUSERBASE",
    "PYTHONSTARTUP",
    "PYTHONEXECUTABLE",
    "PYTHONPYCACHEPREFIX",
    "__PYVENV_LAUNCHER__",
];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PythonRuntime {
    format: String,
    platform: String,
    arch: String,
    version: String,
    interpreter: String,
    sha256: String,
    file_count: usize,
    #[serde(deserialize_with = "python_inventory")]
    files: BTreeMap<String, String>,
}

fn python_inventory<'de, D: serde::Deserializer<'de>>(
    input: D,
) -> Result<BTreeMap<String, String>, D::Error> {
    struct Inventory;
    impl<'de> serde::de::Visitor<'de> for Inventory {
        type Value = BTreeMap<String, String>;

        fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            formatter.write_str("a Python runtime file inventory")
        }

        fn visit_map<M: serde::de::MapAccess<'de>>(
            self,
            mut input: M,
        ) -> Result<Self::Value, M::Error> {
            let mut files = BTreeMap::new();
            while let Some((name, digest)) = input.next_entry()? {
                match files.entry(name) {
                    Entry::Vacant(slot) => {
                        slot.insert(digest);
                    }
                    Entry::Occupied(_) => {
                        return Err(serde::de::Error::custom("duplicate Python runtime file"));
                    }
                }
            }
            Ok(files)
        }
    }
    input.deserialize_map(Inventory)
}

#[derive(Debug)]
struct BundledPython {
    interpreter: PathBuf,
    sha256: String,
}

fn python_metadata(path: &Path) -> Result<fs::Metadata, String> {
    let info = fs::symlink_metadata(path).map_err(|_| PYTHON)?;
    if !(info.is_dir() || info.is_file()) {
        return Err(PYTHON.into());
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if info.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(PYTHON.into());
        }
    }
    Ok(info)
}

// launcher-core accepts canonical drive-letter paths on Windows. Rust canonicalize
// returns verbatim paths there, so remove that prefix only for local drive paths.
#[cfg(windows)]
fn python_drive_path(path: PathBuf) -> Result<PathBuf, String> {
    use std::path::Prefix;

    let mut components = path.components();
    let Some(Component::Prefix(prefix)) = components.next() else {
        return Err(PYTHON.into());
    };
    match prefix.kind() {
        Prefix::Disk(_) => Ok(path),
        Prefix::VerbatimDisk(drive) if components.next() == Some(Component::RootDir) => {
            Ok(PathBuf::from(format!("{}:\\", char::from(drive))).join(components.as_path()))
        }
        _ => Err(PYTHON.into()),
    }
}

fn canonical_python_path(path: &Path) -> Result<(), String> {
    let canonical = path.canonicalize().map_err(|_| PYTHON)?;
    #[cfg(windows)]
    let canonical = python_drive_path(canonical)?;
    if path.as_os_str() != canonical.as_os_str() {
        return Err(PYTHON.into());
    }
    Ok(())
}

fn python_base(sibling: &Path, platform: &str) -> Result<PathBuf, String> {
    let sibling = sibling.to_path_buf();
    #[cfg(windows)]
    let sibling = python_drive_path(sibling)?;
    if !sibling.is_absolute() || sibling.components().any(|part| part == Component::ParentDir) {
        return Err(PYTHON.into());
    }
    let ancestors: Vec<_> = sibling
        .ancestors()
        .filter(|path| path.is_absolute())
        .collect();
    for path in ancestors.into_iter().rev() {
        if !python_metadata(path)?.is_dir() {
            return Err(PYTHON.into());
        }
    }
    canonical_python_path(&sibling)?;
    if platform == "darwin" && sibling.ends_with("Contents/MacOS") {
        return Ok(sibling.parent().ok_or(PYTHON)?.join("Resources"));
    }
    Ok(sibling)
}

fn supported_python_version(version: &str) -> bool {
    let Some((minor, patch)) = version.strip_prefix("3.").and_then(|rest| rest.split_once('.')) else {
        return false;
    };
    minor.len() == 2
        && minor.bytes().all(|b| b.is_ascii_digit())
        && minor >= "13"
        && !patch.is_empty()
        && patch.bytes().all(|b| b.is_ascii_digit())
        && (patch == "0" || !patch.starts_with('0'))
}

fn verify_python_files(root: &Path, files: &mut BTreeMap<String, String>) -> Result<(), String> {
    let mut directories = vec![(root.to_path_buf(), String::new())];
    while let Some((dir, prefix)) = directories.pop() {
        for item in fs::read_dir(dir).map_err(|_| PYTHON)? {
            let item = item.map_err(|_| PYTHON)?;
            let name = item.file_name().into_string().map_err(|_| PYTHON)?;
            if name.ends_with(['.', ' '])
                || name.bytes().any(|b| b < 0x20 || b"\\/:<>\"|?*".contains(&b))
            {
                return Err(PYTHON.into());
            }
            let key = format!("{prefix}{name}");
            let path = item.path();
            if python_metadata(&path)?.is_dir() {
                directories.push((path, format!("{key}/")));
            } else {
                let expected = files.remove(&key).ok_or(PYTHON)?;
                if file_sha256(&path).map_err(|_| PYTHON)? != expected {
                    return Err(PYTHON.into());
                }
            }
        }
    }
    if !files.is_empty() {
        return Err(PYTHON.into());
    }
    Ok(())
}

fn verify_bundled_python(
    sibling: &Path,
    pin: &str,
    platform: &str,
    arch: &str,
) -> Result<BundledPython, String> {
    if !is_digest(pin) {
        return Err(PYTHON.into());
    }
    let base = python_base(sibling, platform)?;
    let root = base.join("python");
    let manifest = base.join("python-runtime.json");
    if !python_metadata(&base)?.is_dir()
        || !python_metadata(&root)?.is_dir()
        || !python_metadata(&manifest)?.is_file()
    {
        return Err(PYTHON.into());
    }
    canonical_python_path(&root)?;
    canonical_python_path(&manifest)?;
    let bytes = fs::read(manifest).map_err(|_| PYTHON)?;
    if sha256(&bytes) != pin {
        return Err(PYTHON.into());
    }
    let mut runtime: PythonRuntime = serde_json::from_slice(&bytes).map_err(|_| PYTHON)?;
    if runtime.format != "gis-python-runtime.v1"
        || runtime.platform != platform
        || runtime.arch != arch
        || !supported_python_version(&runtime.version)
        || runtime.file_count != runtime.files.len()
        || runtime.files.get(&runtime.interpreter) != Some(&runtime.sha256)
    {
        return Err(PYTHON.into());
    }
    verify_python_files(&root, &mut runtime.files)?;

    // The inventory matched native directory entries, including the interpreter.
    let mut interpreter = root;
    interpreter.extend(runtime.interpreter.split('/'));
    canonical_python_path(&interpreter)?;
    let info = python_metadata(&interpreter)?;
    if !info.is_file() {
        return Err(PYTHON.into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if info.mode() & 0o111 == 0 || info.mode() & 0o6022 != 0 {
            return Err(PYTHON.into());
        }
    }
    if platform == "win32"
        && !interpreter
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
    {
        return Err(PYTHON.into());
    }
    Ok(BundledPython {
        interpreter,
        sha256: runtime.sha256,
    })
}

fn discover_python(locations: &Locations) -> Result<BundledPython, String> {
    let pin = option_env!("GIS_LAUNCHER_PYTHON_MANIFEST_SHA256").ok_or(PYTHON)?;
    let platform = match env::consts::OS {
        "linux" => "linux",
        "macos" => "darwin",
        "windows" => "win32",
        _ => return Err(PYTHON.into()),
    };
    let arch = match env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        _ => return Err(PYTHON.into()),
    };
    verify_bundled_python(
        locations.sibling.as_deref().ok_or(PYTHON)?,
        pin,
        platform,
        arch,
    )
}

fn prepare_host_environment(
    command: &mut Command,
    python: Option<&BundledPython>,
    is_set: impl Fn(&str) -> bool,
) -> Result<(), String> {
    if python.is_some() && PYTHON_OVERRIDES.iter().any(|key| is_set(key)) {
        return Err(PYTHON.into());
    }
    command.env_clear();
    if let Some(python) = python {
        command.env("GIS_HOST_PYTHON", &python.interpreter);
        command.env("GIS_LAUNCHER_PYTHON", &python.interpreter);
        command.env("GIS_LAUNCHER_PYTHON_SHA256", &python.sha256);
    }
    Ok(())
}

impl Core {
    /// Start the pinned launcher build and its verified Python runtime.
    /// A missing or invalid Python runtime or an ambient Python override prevents host startup.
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
        let python = discover_python(locations)?;
        Self::spawn_installed(&trusted, root, locations, &node, pin, Some(&python))
    }

    /// Launch an explicitly provisioned production build with Python beside the current executable
    /// or in its macOS app resources.
    pub fn spawn(trusted: &Path, root: &Path, digest: &str) -> Result<Self, String> {
        let locations = Locations {
            sibling: env::current_exe()
                .ok()
                .and_then(|path| path.parent().map(PathBuf::from)),
            ..Locations::default()
        };
        Self::discover(Some(trusted.into()), &locations, root, digest)
    }

    /// Start the explicit dev-test build with a test-owned Node pin.
    pub fn spawn_test(trusted: &Path, root: &Path, node: &Path, pin: &str) -> Result<Self, String> {
        let trusted = checked_build(trusted, None)?;
        Self::spawn_installed(&trusted, root, &Locations::default(), node, pin, None)
    }

    fn spawn_installed(
        trusted: &Path,
        root: &Path,
        locations: &Locations,
        node: &Path,
        pin: &str,
        python: Option<&BundledPython>,
    ) -> Result<Self, String> {
        if !root.is_absolute() {
            return Err(PATHS.into());
        }
        let cli = trusted.join(ENTRY_DIR).join("cli.ts");
        let mut command = Command::new(trusted_node(node, pin)?);
        prepare_host_environment(&mut command, python, |name| env::var_os(name).is_some())?;
        for (key, path) in [
            ("GIS_LAUNCHER_RESOURCES", &locations.resources),
            ("GIS_LAUNCHER_SIBLING", &locations.sibling),
            ("GIS_LAUNCHER_SYSTEM_DATA", &locations.system_data),
        ] {
            if let Some(path) = path {
                command.env(key, path);
            }
        }
        for name in [
            "GIS_LAUNCHER_RELEASE_DIR",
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
            .env("GIS_LAUNCHER_NATIVE_PIPE", "1")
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
            candidates: Candidates::default(),
        })
    }

    fn exchange(&mut self, message: Value) -> Result<Value, String> {
        let mut line = message.to_string();
        if line.len() > 65536 {
            return Err("IPC_SIZE".into());
        }
        line.push('\n');
        let sent = self.input.as_mut().ok_or(IPC)?.write_all(line.as_bytes());
        self.receive(sent)
    }

    fn receive(&mut self, sent: io::Result<()>) -> Result<Value, String> {
        if sent.is_ok() {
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

    /// Dispatch one private-pipe request. Pack switches return as soon as core reserves the operation.
    /// Retain release paths within this process and return only the current candidate IDs.
    /// A terminal switch poll can also return a separate grant for native workbench reload.
    pub fn call(&mut self, request: Request) -> Result<Reply, String> {
        match &request {
            Request::List {} => {
                let result = match self.exchange(json!({"action":"list"})) {
                    Ok(result) => result,
                    Err(error) => {
                        self.candidates.active.clear();
                        return Err(error);
                    }
                };
                return Ok(Reply::Data(self.candidates.project(result)?));
            }
            Request::Configure { policy } => {
                let release = self
                    .candidates
                    .active
                    .get(&policy.candidate_id)
                    .ok_or("RELEASE_CANDIDATE_UNAVAILABLE")?;
                let result = self.exchange(json!({"action":"configure", "policy":{
                    "directory":release.directory, "digest":release.digest,
                    "rates":policy.rates, "budgetCap":policy.budget_cap
                }}))?;
                self.candidates.active.clear();
                return Ok(Reply::Data(project_fields(result, &["configured"])?));
            }
            Request::InitCredential {} => return Err("NATIVE_CREDENTIAL_PROMPT_REQUIRED".into()),
            Request::CredentialStatus {} => {
                let result = self
                    .exchange(json!({"action":"credential-status"}))
                    .map_err(|_| CREDENTIAL)?;
                return Ok(Reply::Data(credential_report(result)?));
            }
            Request::Create { packs, .. } | Request::Update { packs, .. } => {
                check_packs(packs, None)?;
            }
            Request::OperationStatus { operation_id } if !is_operation_id(operation_id) => {
                return Err("INVALID_OPERATION_ID".into());
            }
            Request::Verify { id, grant } | Request::Start { id, grant } => {
                let list = self.exchange(json!({"action":"status"}))?;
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
            Request::Status {} => Ok(Reply::Data(project_fields(result, STATUS_FIELDS)?)),
            Request::GetPolicy {} | Request::UpdatePolicy { .. } => {
                Ok(Reply::Data(policy_report(result)?))
            }
            Request::PreviewPackSwitch { .. } => Ok(Reply::Data(project_fields(
                result,
                &[
                    "allowed",
                    "mutualExclusions",
                    "warnings",
                    "addedPacks",
                    "removedPacks",
                    "addedTools",
                    "removedTools",
                    "addedDeferredTools",
                    "removedDeferredTools",
                    "runtimeRequirements",
                    "previousDeploymentDigest",
                    "targetDeploymentDigest",
                ],
            )?)),
            Request::SwitchPacks { .. } => Ok(Reply::Data(operation_report(result, None)?)),
            Request::OperationStatus { operation_id } => {
                let status = operation_report(result, Some(&operation_id))?;
                if !matches!(status["state"].as_str(), Some("completed" | "rolled-back")) {
                    return Ok(Reply::Data(status));
                }
                let reload = self.exchange(json!({
                    "action":"take-workbench-reload", "operationId":operation_id
                }))?;
                if reload.is_null() {
                    return Ok(Reply::Data(status));
                }
                let (id, grant) = workbench(&reload).ok_or("INVALID_WORKBENCH")?;
                Ok(Reply::Reload {
                    id: id.into(),
                    grant,
                    status,
                })
            }
            Request::Start { id, .. } => match workbench(&result) {
                Some((reported_id, grant)) if reported_id == id => Ok(Reply::Open { id, grant }),
                _ => {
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

    /// Pass a key collected by the native prompt to core, clearing the input and frame before waiting.
    pub fn initialize_credential(&mut self, secret: CredentialInput) -> Result<Value, String> {
        let prefix = b"{\"action\":\"init-credential\",\"key\":";
        // Each printable ASCII byte uses at most two bytes in a JSON string.
        let mut line = CredentialInput(Vec::with_capacity(prefix.len() + 2 * secret.0.len() + 4));
        line.0.extend_from_slice(prefix);
        let key = std::str::from_utf8(&secret.0).map_err(|_| CREDENTIAL)?;
        serde_json::to_writer(&mut line.0, key).map_err(|_| CREDENTIAL)?;
        line.0.extend_from_slice(b"}\n");
        drop(secret);
        let sent = self.input.as_mut().ok_or(IPC)?.write_all(&line.0);
        drop(line);
        credential_report(self.receive(sent).map_err(|_| CREDENTIAL)?)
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

fn project_fields(mut value: Value, fields: &[&str]) -> Result<Value, String> {
    value
        .as_object_mut()
        .ok_or(IPC)?
        .retain(|key, _| fields.contains(&key.as_str()));
    Ok(value)
}

fn policy_report(result: Value) -> Result<Value, String> {
    let revision = result["revision"]
        .as_str()
        .filter(|value| is_digest(value))
        .ok_or(IPC)?;
    let mut policy = project_fields(
        result["policy"].clone(),
        &[
            "probeTimeoutMs",
            "startupTimeoutMs",
            "concurrency",
            "minBytes",
            "rates",
            "budgetCap",
        ],
    )?;
    let rates: BTreeMap<String, ModelRate> =
        serde_json::from_value(policy["rates"].take()).map_err(|_| IPC)?;
    if rates.keys().any(|model| {
        !(1..=80).contains(&model.len())
            || !model
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b".-".contains(&b))
    }) {
        return Err(IPC.into());
    }
    policy["rates"] = json!(rates);
    let mut report = json!({"revision":revision,"policy":policy});
    if result["effectScope"] == "launcher-restart" {
        report["effectScope"] = json!("launcher-restart");
    }
    Ok(report)
}

fn is_operation_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    bytes.len() == 36
        && bytes[14] == b'4'
        && b"89ab".contains(&bytes[19])
        && bytes.iter().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => *b == b'-',
            _ => b.is_ascii_digit() || (b'a'..=b'f').contains(b),
        })
}

fn operation_report(result: Value, expected: Option<&str>) -> Result<Value, String> {
    let id = result["operationId"]
        .as_str()
        .filter(|id| is_operation_id(id))
        .filter(|id| expected.is_none_or(|requested| requested == *id))
        .ok_or(IPC)?;
    let state = result["state"].as_str().ok_or(IPC)?;
    if !matches!(
        state,
        "pending"
            | "freezing"
            | "stopping"
            | "switching"
            | "starting"
            | "completed"
            | "rejected-busy"
            | "rolled-back"
            | "manual-recovery-required"
    ) || (expected.is_none() && state != "pending")
    {
        return Err(IPC.into());
    }
    let mut report = json!({"operationId":id,"state":state});
    if let Some(
        reason @ ("HOST_BUSY"
        | "FREEZE_UNCONFIRMED"
        | "CHECK_PREVIOUS_CLEANUP"
        | "CHECK_TARGET_CLEANUP"
        | "CHECK_ROLLBACK_CLEANUP"
        | "DEVELOPER_GRANT_REQUIRED"
        | "TARGET_START_FAILED"
        | "ROLLBACK_FAILED"
        | "CHECK_SWITCH_JOURNAL"
        | "CHECK_INSTANCE_CONFIG"
        | "SWITCH_INTERRUPTED"),
    ) = result["reason"].as_str()
    {
        if expected.is_some() {
            report["reason"] = json!(reason);
        }
    }
    Ok(report)
}

fn credential_report(result: Value) -> Result<Value, String> {
    let backend = match &result["backend"] {
        Value::Null => None,
        Value::String(value)
            if matches!(
                value.as_str(),
                "secret-service" | "keychain" | "credential-manager"
            ) =>
        {
            Some(value.as_str())
        }
        _ => return Err(CREDENTIAL.into()),
    };
    let status = result["status"].as_str().ok_or(CREDENTIAL)?;
    // Only core's fixed guidance may cross the renderer boundary.
    let guidance = match status {
        "configured" => None,
        "missing" => Some("Enter the DeepSeek API key using the native launcher setup."),
        "invalid-input" => Some("Enter an API key within the native store’s size limit using printable ASCII without spaces."),
        "verification-failed" => Some("The key could not be verified. Review the entry in the OS credential store, then run setup again."),
        "backend-unavailable" => Some(match backend {
            Some("secret-service") => "Install libsecret tools and start and unlock Secret Service in your desktop session.",
            Some("keychain") => "Unlock your macOS login Keychain, allow launcher access, and check the trusted launcher Python.",
            Some("credential-manager") => "Sign in to Windows interactively and check Credential Manager and the trusted launcher Python.",
            _ => "Use a supported Linux, macOS, or Windows host.",
        }),
        _ => return Err(CREDENTIAL.into()),
    };
    Ok(json!({"status":status,"backend":backend,"remediation":guidance}))
}

const MAX_KEY_BYTES: usize = 4096;

/// Owned native input. The bytes are cleared on every return path.
pub struct CredentialInput(Vec<u8>);

impl CredentialInput {
    /// Take ownership of bytes read from a trusted native input source.
    pub fn from_bytes(bytes: Vec<u8>) -> Result<Self, String> {
        let secret = Self(bytes);
        if secret.0.is_empty()
            || secret.0.len() > MAX_KEY_BYTES
            || !secret.0.iter().all(|byte| (b'!'..=b'~').contains(byte))
        {
            return Err("INVALID_CREDENTIAL_INPUT".into());
        }
        Ok(secret)
    }

    /// Read a masked native prompt. The input goes directly to the launcher pipe.
    pub fn prompt() -> Result<Self, String> {
        native_credential_prompt()
    }
}

impl Drop for CredentialInput {
    fn drop(&mut self) {
        wipe(&mut self.0);
    }
}

fn wipe<T: Copy + Default>(buffer: &mut [T]) {
    for item in buffer {
        // The allocation may be freed immediately after this loop.
        unsafe { std::ptr::write_volatile(item, T::default()) };
    }
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn native_credential_prompt() -> Result<CredentialInput, String> {
    const PROMPT: &str = "CHECK_NATIVE_CREDENTIAL_PROMPT";
    #[cfg(target_os = "linux")]
    let mut command = {
        let mut command = Command::new("/usr/bin/zenity");
        command.args([
            "--entry",
            "--hide-text",
            "--title=GIS Launcher",
            "--text=DeepSeek API key",
        ]);
        command
    };
    #[cfg(target_os = "macos")]
    let mut command = {
        let mut command = Command::new("/usr/bin/osascript");
        command.args(["-e", r#"try
            return text returned of (display dialog "DeepSeek API key" default answer "" with hidden answer with title "GIS Launcher")
        on error number -128
            return ""
        end try"#]);
        command
    };
    command.env_clear();
    for name in [
        "HOME",
        "LANG",
        "DISPLAY",
        "WAYLAND_DISPLAY",
        "XAUTHORITY",
        "XDG_RUNTIME_DIR",
        "DBUS_SESSION_BUS_ADDRESS",
    ] {
        if let Some(value) = env::var_os(name) {
            command.env(name, value);
        }
    }
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| PROMPT)?;
    let limit = MAX_KEY_BYTES + 2;
    let mut secret = CredentialInput(Vec::with_capacity(limit + 1));
    let read = child
        .stdout
        .take()
        .expect("piped prompt output")
        .take(limit as u64)
        .read_to_end(&mut secret.0);
    let status = child.wait().map_err(|_| PROMPT)?;
    read.map_err(|_| PROMPT)?;
    #[cfg(target_os = "linux")]
    if status.code() == Some(1) {
        return Err("CREDENTIAL_PROMPT_CANCELLED".into());
    }
    if !status.success() {
        return Err(PROMPT.into());
    }
    if secret.0.last() == Some(&b'\n') {
        secret.0.pop();
    }
    if secret.0.is_empty() {
        return Err("CREDENTIAL_PROMPT_CANCELLED".into());
    }
    CredentialInput::from_bytes(std::mem::take(&mut secret.0))
}

#[cfg(windows)]
fn native_credential_prompt() -> Result<CredentialInput, String> {
    use std::{ffi::c_void, mem::size_of, ptr};

    #[repr(C)]
    struct PromptInfo {
        size: u32,
        parent: *mut c_void,
        message: *const u16,
        caption: *const u16,
        banner: *mut c_void,
    }

    #[link(name = "credui")]
    extern "system" {
        fn CredUIPromptForCredentialsW(
            info: *const PromptInfo,
            target: *const u16,
            context: *const c_void,
            error: u32,
            username: *mut u16,
            username_len: u32,
            password: *mut u16,
            password_len: u32,
            save: *mut i32,
            flags: u32,
        ) -> u32;
    }

    const DO_NOT_PERSIST: u32 = 0x2;
    const ALWAYS_SHOW_UI: u32 = 0x80;
    const GENERIC_CREDENTIALS: u32 = 0x40000;
    const KEEP_USERNAME: u32 = 0x100000;
    let wide = |text: &str| text.encode_utf16().chain(Some(0)).collect::<Vec<_>>();
    let (caption, message, target) = (
        wide("GIS Launcher"),
        wide("Enter your DeepSeek API key."),
        wide("GIS Launcher (DeepSeek)"),
    );
    let info = PromptInfo {
        size: size_of::<PromptInfo>() as u32,
        parent: ptr::null_mut(),
        message: message.as_ptr(),
        caption: caption.as_ptr(),
        banner: ptr::null_mut(),
    };
    let mut username = wide("DeepSeek");
    username.resize(514, 0);
    let mut password = [0u16; 257];
    let mut save = 0;
    // CredUI receives writable buffers and owns neither allocation.
    let result = unsafe {
        CredUIPromptForCredentialsW(
            &info,
            target.as_ptr(),
            ptr::null(),
            0,
            username.as_mut_ptr(),
            username.len() as u32,
            password.as_mut_ptr(),
            password.len() as u32,
            &mut save,
            DO_NOT_PERSIST | ALWAYS_SHOW_UI | GENERIC_CREDENTIALS | KEEP_USERNAME,
        )
    };
    let mut secret = CredentialInput(Vec::with_capacity(password.len()));
    if result == 0 {
        for unit in password.iter().copied().take_while(|unit| *unit != 0) {
            secret.0.push(u8::try_from(unit).unwrap_or(0));
        }
    }
    wipe(&mut password);
    match result {
        0 => CredentialInput::from_bytes(std::mem::take(&mut secret.0)),
        1223 => Err("CREDENTIAL_PROMPT_CANCELLED".into()),
        _ => Err("CHECK_NATIVE_CREDENTIAL_PROMPT".into()),
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn native_credential_prompt() -> Result<CredentialInput, String> {
    Err("CHECK_NATIVE_CREDENTIAL_PROMPT".into())
}

fn check_packs(packs: &[String], grant: Option<bool>) -> Result<(), String> {
    let dev = packs.iter().any(|id| id == DEV);
    if (dev && packs.iter().any(|id| id == ALL)) || grant.is_some_and(|flag| flag != dev) {
        return Err("DEVELOPER_GRANT_REQUIRED".into());
    }
    Ok(())
}

fn workbench(result: &Value) -> Option<(&str, WorkbenchGrant)> {
    let id = result["id"].as_str()?;
    let port = result["url"].as_str()?.strip_prefix("http://127.0.0.1:")?;
    let token = result["token"].as_str()?;
    if !(1..=63).contains(&id.len())
        || b"_-".contains(id.as_bytes().first()?)
        || !id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"_-".contains(&b))
        || !port.bytes().all(|b| b.is_ascii_digit())
        || port.parse::<u16>().ok()? == 0
        || token.is_empty()
        || !token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return None;
    }
    Some((
        id,
        WorkbenchGrant {
            port: port.parse().ok()?,
            token: token.into(),
        },
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct PythonFixture {
        scratch: tempfile::TempDir,
        binaries: PathBuf,
        root: PathBuf,
        interpreter: PathBuf,
        library: PathBuf,
        manifest: PathBuf,
        spec: Value,
    }

    impl PythonFixture {
        fn new(platform: &str) -> Self {
            let scratch = tempfile::tempdir().unwrap();
            let deployment = scratch.path().canonicalize().unwrap().join("deployment");
            let (binaries, base) = if platform == "darwin" {
                let contents = deployment.join("GIS-Launcher.app").join("Contents");
                (contents.join("MacOS"), contents.join("Resources"))
            } else {
                (deployment.clone(), deployment)
            };
            fs::create_dir_all(&binaries).unwrap();
            let root = base.join("python");
            let entry = if platform == "win32" {
                "bin/python.exe"
            } else {
                "bin/python3.13"
            };
            let mut interpreter = root.clone();
            interpreter.extend(entry.split('/'));
            let library = root.join("lib").join("module.py");
            for (path, content) in [(&interpreter, "interpreter bytes"), (&library, "module bytes")] {
                fs::create_dir_all(path.parent().unwrap()).unwrap();
                fs::write(path, content).unwrap();
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&interpreter, fs::Permissions::from_mode(0o700)).unwrap();
            }
            let sha = sha256(b"interpreter bytes");
            let spec = json!({
                "format": "gis-python-runtime.v1", "platform": platform, "arch": "x64",
                "version": "3.13.2", "interpreter": entry, "sha256": sha, "fileCount": 2,
                "files": { (entry): sha, "lib/module.py": sha256(b"module bytes") }
            });
            let manifest = base.join("python-runtime.json");
            Self {
                scratch,
                binaries,
                root,
                interpreter,
                library,
                manifest,
                spec,
            }
        }

        fn write_manifest(&self) -> String {
            let bytes = format!("{}\n", self.spec);
            fs::write(&self.manifest, &bytes).unwrap();
            sha256(bytes.as_bytes())
        }

        fn verify(&self, pin: &str) -> Result<BundledPython, String> {
            verify_bundled_python(
                &self.binaries,
                pin,
                self.spec["platform"].as_str().unwrap(),
                "x64",
            )
        }
    }

    #[test]
    fn verifies_python_in_distribution_layouts() {
        for platform in ["linux", "darwin", "win32"] {
            let fixture = PythonFixture::new(platform);
            let python = fixture.verify(&fixture.write_manifest()).unwrap();
            let expected = fixture.interpreter.canonicalize().unwrap();
            #[cfg(windows)]
            let expected = python_drive_path(expected).unwrap();
            assert_eq!(python.interpreter, expected);
            assert_eq!(python.sha256, sha256(b"interpreter bytes"));
        }
    }

    #[test]
    fn requires_a_manifest_and_its_exact_byte_pin() {
        let fixture = PythonFixture::new("linux");
        assert_eq!(fixture.verify(&"ab".repeat(32)).unwrap_err(), PYTHON);
        let pin = fixture.write_manifest();
        assert_eq!(fixture.verify("").unwrap_err(), PYTHON);
        assert_eq!(fixture.verify(&"ab".repeat(32)).unwrap_err(), PYTHON);
        fs::write(&fixture.manifest, format!("{}", fixture.spec)).unwrap();
        assert_eq!(fixture.verify(&pin).unwrap_err(), PYTHON);
    }

    #[test]
    fn rejects_a_noncanonical_runtime_location() {
        let fixture = PythonFixture::new("linux");
        let pin = fixture.write_manifest();
        let sibling = fixture.binaries.join("../deployment");
        assert_eq!(
            verify_bundled_python(&sibling, &pin, "linux", "x64").unwrap_err(),
            PYTHON
        );
    }

    #[test]
    fn rejects_python_target_mismatches() {
        let fixture = PythonFixture::new("linux");
        let pin = fixture.write_manifest();
        for (platform, arch) in [("win32", "x64"), ("linux", "arm64")] {
            assert_eq!(
                verify_bundled_python(&fixture.binaries, &pin, platform, arch).unwrap_err(),
                PYTHON
            );
        }
    }

    #[test]
    fn rejects_interpreter_and_library_tampering() {
        for tamper_interpreter in [true, false] {
            let fixture = PythonFixture::new("linux");
            let pin = fixture.write_manifest();
            let target = if tamper_interpreter {
                &fixture.interpreter
            } else {
                &fixture.library
            };
            fs::write(target, b"changed bytes").unwrap();
            assert_eq!(fixture.verify(&pin).unwrap_err(), PYTHON);
        }
    }

    #[test]
    fn rejects_extra_or_missing_files() {
        let fixture = PythonFixture::new("linux");
        let pin = fixture.write_manifest();
        let extra = fixture.root.join("lib/extra.py");
        fs::write(&extra, b"extra").unwrap();
        assert_eq!(fixture.verify(&pin).unwrap_err(), PYTHON);
        fs::remove_file(extra).unwrap();
        fs::remove_file(&fixture.library).unwrap();
        assert_eq!(fixture.verify(&pin).unwrap_err(), PYTHON);
        fs::write(&fixture.library, b"module bytes").unwrap();
        fs::remove_file(&fixture.interpreter).unwrap();
        assert_eq!(fixture.verify(&pin).unwrap_err(), PYTHON);
    }

    #[test]
    fn rejects_invalid_pinned_manifest_inventory() {
        for (field, value) in [
            ("format", json!("gis-python-runtime.v2")),
            ("version", json!("3.12.9")),
            ("fileCount", json!(3)),
            ("interpreter", json!("bin/../bin/python3.13")),
            ("sha256", json!("ab".repeat(32))),
        ] {
            let mut fixture = PythonFixture::new("linux");
            fixture.spec[field] = value;
            assert_eq!(fixture.verify(&fixture.write_manifest()).unwrap_err(), PYTHON, "{field}");
        }
        let mut fixture = PythonFixture::new("linux");
        fixture.spec["files"]["lib/../lib/module.py"] =
            fixture.spec["files"].as_object_mut().unwrap().remove("lib/module.py").unwrap();
        assert_eq!(fixture.verify(&fixture.write_manifest()).unwrap_err(), PYTHON);

        let fixture = PythonFixture::new("linux");
        let spec = fixture.spec.to_string();
        let entry = format!("\"lib/module.py\":{}", fixture.spec["files"]["lib/module.py"]);
        let duplicate = spec.replace(&entry, &format!("{entry},{entry}"));
        assert_ne!(spec, duplicate);
        fs::write(&fixture.manifest, &duplicate).unwrap();
        assert_eq!(fixture.verify(&sha256(duplicate.as_bytes())).unwrap_err(), PYTHON);
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlinks_even_when_target_bytes_match() {
        use std::os::unix::fs::symlink;

        for entry in ["ancestor", "root", "manifest", "directory", "interpreter", "library"] {
            let fixture = PythonFixture::new("linux");
            let pin = fixture.write_manifest();
            let link = match entry {
                "ancestor" => fixture.binaries.clone(),
                "root" => fixture.root.clone(),
                "manifest" => fixture.manifest.clone(),
                "directory" => fixture.library.parent().unwrap().to_path_buf(),
                "interpreter" => fixture.interpreter.clone(),
                "library" => fixture.library.clone(),
                _ => unreachable!(),
            };
            let target = fixture.scratch.path().join("moved");
            fs::rename(&link, &target).unwrap();
            symlink(target, link).unwrap();
            assert_eq!(fixture.verify(&pin).unwrap_err(), PYTHON, "{entry}");
        }
    }

    #[test]
    fn sets_verified_python_after_clearing_command_environment() {
        let fixture = PythonFixture::new("linux");
        let python = fixture.verify(&fixture.write_manifest()).unwrap();
        let mut command = Command::new("fixture");
        command.env("GIS_HOST_PYTHON", "external");
        command.env("PYTHONPATH", "external");
        command.env("PYTHONHOME", "external");
        command.env("UNRELATED_VARIABLE", "external");
        prepare_host_environment(&mut command, Some(&python), |_| false).unwrap();
        let variables: BTreeMap<_, _> = command.get_envs().collect();
        assert_eq!(
            variables,
            BTreeMap::from([
                ("GIS_HOST_PYTHON".as_ref(), Some(python.interpreter.as_os_str())),
                ("GIS_LAUNCHER_PYTHON".as_ref(), Some(python.interpreter.as_os_str())),
                ("GIS_LAUNCHER_PYTHON_SHA256".as_ref(), Some(python.sha256.as_ref())),
            ])
        );
    }

    #[test]
    fn rejects_ambient_python_overrides() {
        let fixture = PythonFixture::new("linux");
        let python = fixture.verify(&fixture.write_manifest()).unwrap();
        for key in PYTHON_OVERRIDES {
            let mut command = Command::new("fixture");
            let result = prepare_host_environment(&mut command, Some(&python), |name| name == *key);
            assert_eq!(result.unwrap_err(), PYTHON, "{key}");
            assert_eq!(command.get_envs().count(), 0);
        }
    }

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
