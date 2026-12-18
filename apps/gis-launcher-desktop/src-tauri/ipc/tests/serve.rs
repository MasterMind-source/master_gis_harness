//! Exercise the actual private-pipe protocol. No API requests or user configuration.
use gis_launcher_ipc::{Core, Reply, Request};
use serde_json::{json, Value};
use std::{env, fs, net::TcpStream, path::PathBuf};

fn checkout() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../..")
        .canonicalize()
        .unwrap()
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
    let root = tempfile::tempdir().unwrap();
    let cli = checkout().join("packages/gis/launcher-core/src/cli.ts");
    let mut core = Core::spawn(&cli, root.path()).unwrap();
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
    assert!(!root.path().join("host/usage.sqlite-wal").exists());
}

#[test]
fn only_typed_actions_cross_the_pipe() {
    for message in [
        json!({"action":"shutdown"}),
        json!({"action":"start","id":"a"}),
        json!({"action":"list","path":"/"}),
        json!({"action":"stop"}),
    ] {
        assert!(serde_json::from_value::<Request>(message).is_err());
    }
}

#[test]
fn refuses_external_navigation_and_stops_on_invalid_readiness() {
    let root = tempfile::tempdir().unwrap();
    let cli = root.path().join("mock.mjs");
    fs::write(&cli, r#"
        import {createInterface} from 'node:readline'
        let stopped = false
        for await(const line of createInterface({input:process.stdin})) {
          const {action,id} = JSON.parse(line)
          if(action === 'shutdown') break
          if(action === 'stop') stopped = true
          const result = action === 'list' ? {instances:[{id:'a',packs:['gis-pack-workbench-all']}]} :
            action === 'start' ? {id,url:'http://127.0.0.1:5@elsewhere',token:'abc'} : stopped
          console.log(JSON.stringify({result}))
        }"#).unwrap();
    let mut core = Core::spawn(&cli, root.path()).unwrap();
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
    let cli = root.path().join("mock.mjs");
    fs::write(
        &cli,
        "process.stdin.once('data',()=>console.log('private junk'))",
    )
    .unwrap();
    let mut core = Core::spawn(&cli, root.path()).unwrap();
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
#[ignore = "Linux: requires built DSH and GIS_TEST_PACKS with W2 test public key"]
fn signed_launch_stop_and_exit_while_running() {
    let root = tempfile::tempdir().unwrap();
    let directory = PathBuf::from(env::var_os("GIS_TEST_PACKS").unwrap());
    let policy = json!({"checkout":checkout(),"directory":directory,"publicKey":directory.join("sha256.json.test.pub"),
        "rates":{"deepseek-flash":{"context":1048576,"input":1,"output":2}}});
    fs::write(root.path().join("policy.json"), policy.to_string()).unwrap();
    let cli = checkout().join("packages/gis/launcher-core/lib/cli.js");
    let mut core = Core::spawn(&cli, root.path()).unwrap();
    data(
        &mut core,
        json!({"action":"create","id":"city","mode":"native","engine":"docker","packs":["gis-pack-vector-data","gis-pack-cartography"]}),
    );
    let verified = data(
        &mut core,
        json!({"action":"verify","id":"city","authorizeGeoaiDev":false}),
    );
    assert!(verified.get("patch").is_none() && verified["digest"].as_str().unwrap().len() == 64);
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
    let logs = fs::read_dir(root.path().join("instances/city/logs")).unwrap();
    let mut count = 0;
    for log in logs {
        let row: Value = serde_json::from_slice(&fs::read(log.unwrap().path()).unwrap()).unwrap();
        assert_eq!(row["events"], json!(["starting", "ready", "stopped"]));
        assert_eq!(row["exit"], 0);
        count += 1;
    }
    assert_eq!(count, 2);
    for file in ["host/usage.sqlite-wal", "host/usage.sqlite-shm"] {
        assert!(!root.path().join(file).exists());
    }
}

#[test]
fn shutdown_reports_uncertain_cleanup() {
    let root = tempfile::tempdir().unwrap();
    let cli = root.path().join("mock.mjs");
    fs::write(&cli, "process.stdin.on('data',()=>{process.exitCode=1})").unwrap();
    let mut core = Core::spawn(&cli, root.path()).unwrap();
    assert_eq!(core.shutdown().unwrap_err(), "CHECK_CLEANUP_LOG");
    assert_eq!(core.shutdown().unwrap_err(), "CHECK_CLEANUP_LOG");
}
