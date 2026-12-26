//! One private launcher-core process per desktop. The owner serializes calls and joins it on exit.
//!
//! Set `GIS_LAUNCHER_PYTHON_MANIFEST_SHA256` when compiling to the digest printed by
//! `sign.mjs python-manifest`. Deploy the matching `python/` and `python-runtime.json` together.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{btree_map::Entry, BTreeMap},
    env, fs,
    io::{self, BufRead, BufReader, Read, Write},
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
