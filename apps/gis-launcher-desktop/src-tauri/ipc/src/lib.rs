//! One private launcher-core process per desktop. The owner serializes calls and joins it on exit.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    env,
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

/// The renderer cannot select a CLI, a root, a URL or the shutdown action.
#[derive(Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "kebab-case", deny_unknown_fields)]
pub enum Request {
    List {},
    Usage {},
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

impl Core {
    /// Start the trusted Node entry with anonymous pipes and no ambient credentials or preload flags.
    pub fn spawn(cli: &Path, root: &Path) -> Result<Self, String> {
        if !root.is_absolute() || !cli.is_absolute() || !cli.is_file() {
            return Err("CHECK_LAUNCHER_PATHS".into());
        }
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
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000); // CREATE_NO_WINDOW
        }
        let mut child = command
            .arg(cli)
            .arg(root)
            .arg("serve")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| "CHECK_LAUNCHER_PATHS")?;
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
