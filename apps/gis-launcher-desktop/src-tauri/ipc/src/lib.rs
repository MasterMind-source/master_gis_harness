//! One private launcher-core process per desktop. The owner serializes calls and joins it on exit.
//!
//! Set `GIS_LAUNCHER_PYTHON_MANIFEST_SHA256` when compiling to the digest printed by
//! `sign.mjs python-manifest`. Deploy the matching `python/` and `python-runtime.json` together.

mod candidates;
mod credentials;
mod projection;
mod protocol;
mod python;
mod trust;
mod workbench;

pub use credentials::CredentialInput;
pub use protocol::{InitialPolicy, PolicyPatch, Reply, Request};
pub use trust::Locations;
pub use workbench::WorkbenchGrant;

use self::{
    candidates::Candidates,
    protocol::Envelope,
    python::{discover_python, prepare_host_environment, prepare_test_environment, BundledPython},
    trust::{checked_build, discover_build, is_digest, trusted_node, ENTRY_DIR, NODE, PATHS},
};
use serde_json::Value;
use std::{
    env,
    io::{self, BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, Command, Stdio},
    sync::mpsc::{self, Receiver},
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

const IPC: &str = "IPC_UNAVAILABLE";
const CLEANUP: &str = "CHECK_CLEANUP_LOG";

pub struct Core {
    child: Child,
    input: Option<ChildStdin>,
    replies: Receiver<Envelope>,
    reader: Option<JoinHandle<()>>,
    closed: Option<Result<(), String>>,
    candidates: Candidates,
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

    /// Start the dev-test build with a test-owned Node pin. An explicit GIS_LAUNCHER_PYTHON
    /// requires a matching GIS_LAUNCHER_PYTHON_SHA256 before it reaches the child.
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
        match python {
            Some(runtime) => prepare_host_environment(&mut command, runtime, |key| env::var_os(key).is_some())?,
            None => prepare_test_environment(
                &mut command,
                env::var_os("GIS_LAUNCHER_PYTHON"),
                env::var_os("GIS_LAUNCHER_PYTHON_SHA256"),
            )?,
        }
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
