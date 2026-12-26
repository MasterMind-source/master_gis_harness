//! Exercise the actual private-pipe protocol. No API requests or user configuration.
use gis_launcher_ipc::{Core, Reply, Request};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    net::TcpStream,
    path::{Path, PathBuf},
    process::Command,
};

fn checkout() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../..")
        .canonicalize()
        .unwrap()
}

fn node(script: &Path, args: &[&std::ffi::OsStr]) -> String {
    let output = Command::new("node")
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .arg(script)
        .args(args)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap().trim().to_owned()
}

fn spawn_test(trusted: &Path, root: &Path) -> Result<Core, String> {
    // Only the fixture builder uses PATH. Pin its actual executable for every private-pipe launch.
    static PIN: std::sync::OnceLock<(PathBuf, String)> = std::sync::OnceLock::new();
    let (path, digest) = PIN.get_or_init(|| {
        let path = PathBuf::from(node(Path::new("-p"), &["process.execPath".as_ref()]));
        let digest = Sha256::digest(fs::read(&path).unwrap())
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        (path, digest)
    });
    Core::spawn_test(trusted, root, path, digest)
}

fn build(trusted: &Path, action: &str, extra: Option<&Path>) -> String {
    let mut args = vec![std::ffi::OsStr::new(action), trusted.as_os_str()];
    args.extend(extra.map(Path::as_os_str));
    node(&checkout().join("scripts/gis-pack/sign.mjs"), &args)
}

fn replace(path: &Path, bytes: &[u8]) {
    let original = fs::metadata(path).unwrap().permissions();
    let mut writable = original.clone();
    writable.set_readonly(false);
    fs::set_permissions(path, writable).unwrap();
    fs::write(path, bytes).unwrap();
    fs::set_permissions(path, original).unwrap();
}

fn mock(trusted: &Path, code: &str) {
    build(trusted, "test-build", None);
    let cli = "packages/gis/launcher-core/src/cli.ts";
    replace(&trusted.join(cli), code.as_bytes());
    let path = trusted.join("launcher.json");
    let mut seal: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    seal["files"][cli] = json!(Sha256::digest(code.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>());
    replace(&path, seal.to_string().as_bytes());
}

#[test]
fn rejects_unsealed_writable_or_modified_release_before_spawn() {
    let scratch = tempfile::tempdir().unwrap();
    let root = scratch.path().join("root");
    let trusted = scratch.path().join("trusted");
    let digest = build(
        &trusted,
        "release-build",
        Some(&scratch.path().join("publisher.key")),
    );
    let denied = |pin| {
        assert_eq!(
            Core::spawn(&trusted, &root, pin).err().unwrap(),
            "CHECK_LAUNCHER_PATHS"
        )
    };
    denied("untrusted");
    let cli = trusted.join("packages/gis/launcher-core/src/cli.ts");
    let original = fs::metadata(&cli).unwrap().permissions();
    let mut writable = original.clone();
    writable.set_readonly(false);
    fs::set_permissions(&cli, writable).unwrap();
    denied(&digest);
    fs::set_permissions(&cli, original).unwrap();
    for name in [
        "packages/gis/launcher-core/src/cli.ts",
        "packages/gis/launcher-core/src/index.ts",
        "node_modules/@deepseek-ai/dsh-gis-sandbox-runner/hardware.mjs",
    ] {
        let path = trusted.join(name);
        let data = fs::read(&path).unwrap();
        replace(&path, b"modified");
        denied(&digest);
        replace(&path, &data);
    }
    replace(&trusted.join("launcher.json"), b"{}");
    denied(&digest);
}

fn data(core: &mut Core, message: Value) -> Value {
    match core.call(serde_json::from_value(message).unwrap()).unwrap() {
        Reply::Data(value) => value,
        _ => panic!("unexpected grant"),
    }
}

fn error(core: &mut Core, message: Value) -> String {
    core.call(serde_json::from_value(message).unwrap())
        .err()
        .expect("expected refusal")
}

#[test]
fn private_session_retains_selection_and_closes_wal() {
    let scratch = tempfile::tempdir().unwrap();
    let root = scratch.path().join("root");
    let trusted = scratch.path().join("trusted");
    let digest = build(&trusted, "test-build", None);
    for path in [&checkout(), &trusted] {
        assert_eq!(
            Core::spawn(path, &root, &digest).err().unwrap(),
            "CHECK_LAUNCHER_PATHS"
        );
    }
    let mut core = spawn_test(&trusted, &root).unwrap();
    let create = json!({"action":"create","mode":"native","engine":"docker","id":"north","packs":["gis-pack-vector-data"]});
    data(&mut core, create.clone());
    data(&mut core, json!({"action":"select","id":"north"}));
    let list = data(&mut core, json!({"action":"list"}));
    assert_eq!(list["selected"], "north");
    let usage = data(&mut core, json!({"action":"usage"}));
    assert_eq!(usage, list["usage"]);
    for name in ["promptTokens", "completionTokens", "totalTokens"] {
        assert_eq!(usage[name], 0);
    }
    assert_eq!(list["instances"][0]["packs"], create["packs"]);
    assert_eq!(usage["budgetCap"], Value::Null);
    assert_eq!(
        data(&mut core, json!({"action":"gis-doctor","mode":"oci"}))["mode"],
        "oci"
    );
    let packs = json!(["gis-pack-terrain-hydro", "gis-pack-remote-sensing"]);
    let report = data(
        &mut core,
        json!({"action":"gis-doctor","mode":"oci","engine":"podman","packs":packs}),
    );
    assert_eq!(report["engine"], "podman");
    assert_eq!(report["packs"], packs);
    assert!(report["capabilities"]["geoai_gpu"]["affectedTools"].is_array());
    assert_eq!(
        error(&mut core, json!({"action":"stop","id":"north"})),
        "NOT_RUNNING"
    );
    let mut update = create;
    update["action"] = json!("update");
    update["packs"] = json!(["gis-pack-workbench-all", "gis-pack-geoai-dev"]);
    assert_eq!(error(&mut core, update.clone()), "DEVELOPER_GRANT_REQUIRED");
    update["packs"] = json!(["gis-pack-geoai-dev"]);
    data(&mut core, update);
    assert_eq!(
        error(
            &mut core,
            json!({"action":"start","id":"north","authorizeGeoaiDev":false})
        ),
        "DEVELOPER_GRANT_REQUIRED"
    );
    data(&mut core, json!({"action":"delete","id":"north"}));
    assert_eq!(
        data(&mut core, json!({"action":"list"}))["instances"],
        json!([])
    );
    core.shutdown().unwrap();
    core.shutdown().unwrap();
    assert!(!root.join("host/usage.sqlite-wal").exists());
}

#[test]
fn only_typed_actions_cross_the_pipe() {
    assert!(serde_json::from_value::<Request>(json!({"action":"probe","model":"flash","live":false})).is_ok());
    assert!(serde_json::from_value::<Request>(json!({"action":"configure","policy":{
        "directory":"/signed/version","rates":{"flash":{"context":100,"input":1,"output":2}},"budgetCap":500
    }})).is_ok());
    let digest = "ab".repeat(32);
    let selected = json!({"action":"configure","policy":{
        "directory":"/signed/version","digest":digest,"rates":{},"budgetCap":null
    }});
    let request = serde_json::from_value::<Request>(selected.clone()).unwrap();
    assert_eq!(serde_json::to_value(request).unwrap(), selected);
    for message in [
        json!({"action":"shutdown"}),
        json!({"action":"list","node":"/fake/node"}),
        json!({"action":"configure","policy":{"directory":"/signed/version","rates":{},"digest":42}}),
        json!({"action":"configure","policy":{"directory":"/signed/version","rates":{},"digest":null}}),
        json!({"action":"configure","policy":{"directory":"/signed/version","rates":{},"digest":"latest"}}),
        json!({"action":"configure","policy":{"directory":"/signed/version","rates":{},"python":"/fake/python"}}),
        json!({"action":"configure","policy":{"directory":"/signed/version","rates":{},"trustDomain":"dev-test"}}),
        json!({"action":"start","id":"a","authorizeGeoaiDev":false,"digest":digest}),
        json!({"action":"start","id":"a"}),
        json!({"action":"start","id":"a","authorizeGeoaiDev":false,"env":{"GIS_SCIENTIFIC_MEMORY_TIER_GIB":"6"}}),
        json!({"action":"gis-doctor","mode":"native","doctorSnapshot":"/tmp/forged"}),
        json!({"action":"probe","model":"flash","apiKey":"fixture"}),
        json!({"action":"configure","policy":{"directory":"/signed/version","rates":{},"apiKey":"fixture"}}),
        json!({"action":"list","path":"/"}),
        json!({"action":"stop"}),
    ] {
        assert!(serde_json::from_value::<Request>(message).is_err());
    }
}

#[test]
fn trusted_launcher_environment() {
    // Give each case an isolated parent environment without racing other cargo tests.
    let Ok(case) = env::var("IPC_ENV_CASE") else {
        for (case, digest, tier) in [
            ("valid", "ab".repeat(32), "6"),
            ("INVALID_QGIS_DIGEST", "z".repeat(64), "6"),
            ("INVALID_SCIENTIFIC_MEMORY_TIER", "ab".repeat(32), "12"),
        ] {
            let status = Command::new(env::current_exe().unwrap())
                .args(["--exact", "trusted_launcher_environment"])
                .env("IPC_ENV_CASE", case)
                .env("GIS_QGIS_PROCESSING_SHA256", digest)
                .env("GIS_SCIENTIFIC_MEMORY_TIER_GIB", tier)
                .env("GIS_DOCTOR_SNAPSHOT", "ambient")
                .env("GIS_ASSET_ROOT", "ambient")
                .env("GIS_ASSET_IMPORT_ROOT", "ambient")
                .env("DSH_FS_READ_ROOTS", "ambient")
                .env("NODE_OPTIONS", "--invalid-preload")
                .env("DEEPSEEK_API_KEY", "fixture")
                .status()
                .unwrap();
            assert!(status.success(), "{case}");
        }
        return;
    };
    let root = tempfile::tempdir().unwrap();
    let trusted = root.path().join("trusted");
    mock(
        &trusted,
        r#"
        import {createInterface} from 'node:readline'
        const absent = ['IPC_ENV_CASE', 'GIS_DOCTOR_SNAPSHOT', 'GIS_ASSET_ROOT',
          'GIS_ASSET_IMPORT_ROOT', 'DSH_FS_READ_ROOTS', 'NODE_OPTIONS', 'DEEPSEEK_API_KEY']
        const result = absent.every(key => !(key in process.env)) &&
          process.env.GIS_QGIS_PROCESSING_SHA256 === 'ab'.repeat(32) &&
          process.env.GIS_SCIENTIFIC_MEMORY_TIER_GIB === '6'
        for await (const line of createInterface({input:process.stdin})) {
          if (JSON.parse(line).action === 'shutdown') break
          console.log(JSON.stringify({result}))
        }"#,
    );
    let spawned = spawn_test(&trusted, root.path());
    if case == "valid" {
        let mut core = spawned.unwrap();
        assert_eq!(data(&mut core, json!({"action":"usage"})), true);
        core.shutdown().unwrap();
    } else {
        assert_eq!(spawned.err().unwrap(), case);
    }
}

#[test]
fn refuses_external_navigation_and_stops_on_invalid_readiness() {
    let root = tempfile::tempdir().unwrap();
    let trusted = root.path().join("trusted");
    mock(
        &trusted,
        r#"
        import {createInterface} from 'node:readline'
        let stopped = false
        for await(const line of createInterface({input:process.stdin})) {
          const {action,id} = JSON.parse(line)
          if(action === 'shutdown') break
          if(action === 'stop') stopped = true
          const result = action === 'list' ? {instances:[{id:'a',packs:['gis-pack-workbench-all']}]} :
            action === 'start' ? {id,url:'http://127.0.0.1:5@elsewhere',token:'abc'} : stopped
          console.log(JSON.stringify({result}))
        }"#,
    );
    let mut core = spawn_test(&trusted, root.path()).unwrap();
    assert_eq!(
        error(
            &mut core,
            json!({"action":"start","id":"a","authorizeGeoaiDev":true})
        ),
        "DEVELOPER_GRANT_REQUIRED"
    );
    assert_eq!(
        error(
            &mut core,
            json!({"action":"start","id":"a","authorizeGeoaiDev":false})
        ),
        "INVALID_WORKBENCH"
    );
    assert_eq!(data(&mut core, json!({"action":"usage"})), true);
    core.shutdown().unwrap();
}

#[test]
fn broken_frame_closes_session_without_echoing_contents() {
    let root = tempfile::tempdir().unwrap();
    let trusted = root.path().join("trusted");
    mock(
        &trusted,
        "process.stdin.once('data',()=>console.log('private junk'))",
    );
    let mut core = spawn_test(&trusted, root.path()).unwrap();
    assert_eq!(
        error(&mut core, json!({"action":"list"})),
        "IPC_UNAVAILABLE"
    );
    assert_eq!(
        error(&mut core, json!({"action":"usage"})),
        "IPC_UNAVAILABLE"
    );
}

#[test]
#[ignore = "Linux: requires GIS_TEST_INSTALLED pointing to an installed dev-test version"]
fn signed_launch_stop_and_exit_while_running() {
    let scratch = tempfile::tempdir().unwrap();
    let root = scratch.path().join("root");
    fs::create_dir(&root).unwrap();
    let directory = PathBuf::from(env::var_os("GIS_TEST_INSTALLED").unwrap());
    let trusted = scratch.path().join("trusted-test");
    build(&trusted, "test-build", None);
    let policy = json!({"directory":directory,
        "rates":{"deepseek-flash":{"context":1048576,"input":1,"output":2}}});
    fs::write(root.join("policy.json"), policy.to_string()).unwrap();
    let digest = node(
        &trusted.join("scripts/gis-pack/sign.mjs"),
        &["test-verify".as_ref(), directory.as_os_str()],
    );
    let publisher = scratch.path().join("trusted-release");
    let release_pin = build(
        &publisher,
        "release-build",
        Some(&scratch.path().join("publisher.key")),
    );
    let mut release_core = Core::spawn(&publisher, &root, &release_pin).unwrap();
    assert_eq!(
        error(&mut release_core, json!({"action":"list"})),
        "SIGNATURE_INVALID"
    );
    release_core.shutdown().unwrap();
    let mut core = spawn_test(&trusted, &root).unwrap();
    data(
        &mut core,
        json!({"action":"create","id":"city","mode":"native","engine":"docker","packs":["gis-pack-vector-data","gis-pack-cartography"]}),
    );
    let verified = data(
        &mut core,
        json!({"action":"verify","id":"city","authorizeGeoaiDev":false}),
    );
    assert!(verified.get("patch").is_none());
    assert_eq!(verified["digest"], digest);
    for stop in [true, false] {
        let Reply::Open { url, .. } = core
            .call(Request::Start {
                id: "city".into(),
                grant: false,
            })
            .unwrap()
        else {
            panic!("missing workbench")
        };
        let (address, token) = url
            .strip_prefix("http://")
            .unwrap()
            .split_once("/?token=")
            .unwrap();
        assert!(address.starts_with("127.0.0.1:") && token.len() > 16);
        use std::io::{Read, Write};
        let mut client = TcpStream::connect(address).unwrap();
        client
            .set_read_timeout(Some(std::time::Duration::from_secs(5)))
            .unwrap();
        write!(
            client,
            "GET /?token={token} HTTP/1.1\r\nHost: {address}\r\nConnection: close\r\n\r\n"
        )
        .unwrap();
        let mut response = String::new();
        client.read_to_string(&mut response).unwrap();
        assert!(response.starts_with("HTTP/1.1 303 "));
        assert!(response.to_ascii_lowercase().contains("\r\nset-cookie:"));
        assert!(!response.contains(token));
        assert_eq!(data(&mut core, json!({"action":"usage"}))["requests"], 0);
        if stop {
            data(&mut core, json!({"action":"stop","id":"city"}));
        } else {
            core.shutdown().unwrap();
        }
        assert!(TcpStream::connect(address).is_err());
    }
    let logs = fs::read_dir(root.join("instances/city/logs")).unwrap();
    let mut count = 0;
    for log in logs {
        let row: Value = serde_json::from_slice(&fs::read(log.unwrap().path()).unwrap()).unwrap();
        assert_eq!(row["events"], json!(["starting", "ready", "stopped"]));
        assert_eq!(row["exit"], 0);
        count += 1;
    }
    assert_eq!(count, 2);
    for file in ["host/usage.sqlite-wal", "host/usage.sqlite-shm"] {
        assert!(!root.join(file).exists());
    }
}

#[test]
fn shutdown_reports_uncertain_cleanup() {
    let root = tempfile::tempdir().unwrap();
    let trusted = root.path().join("trusted");
    mock(
        &trusted,
        "process.stdin.on('data',()=>{process.exitCode=1})",
    );
    let mut core = spawn_test(&trusted, root.path()).unwrap();
    assert_eq!(core.shutdown().unwrap_err(), "CHECK_CLEANUP_LOG");
    assert_eq!(core.shutdown().unwrap_err(), "CHECK_CLEANUP_LOG");
}
