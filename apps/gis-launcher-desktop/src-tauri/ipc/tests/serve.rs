//! Exercise the actual private-pipe protocol. No API requests or user configuration.
use gis_launcher_ipc::{Core, CredentialInput, Reply, Request};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    io::{BufRead, BufReader, Write},
    net::{TcpListener, TcpStream},
    path::{Path, PathBuf},
    process::{Command, Stdio},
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
    assert!(serde_json::from_value::<Request>(
        json!({"action":"probe","model":"flash","live":false})
    )
    .is_ok());
    let digest = "ab".repeat(32);
    let selected = json!({"action":"configure","policy":{
        "candidateId":"release-opaque","rates":{"flash":{"context":100,"input":1,"output":2}},"budgetCap":500
    }});
    let request = serde_json::from_value::<Request>(selected.clone()).unwrap();
    assert_eq!(serde_json::to_value(request).unwrap(), selected);
    for message in [
        json!({"action":"shutdown"}),
        json!({"action":"list","node":"/fake/node"}),
        json!({"action":"configure","policy":{"directory":"/signed/version","rates":{}}}),
        json!({"action":"configure","policy":{"candidateId":42,"rates":{}}}),
        json!({"action":"configure","policy":{"candidateId":"release-opaque","rates":{},"python":"/fake/python"}}),
        json!({"action":"configure","policy":{"candidateId":"release-opaque","rates":{},"trustDomain":"dev-test"}}),
        json!({"action":"start","id":"a","authorizeGeoaiDev":false,"digest":digest}),
        json!({"action":"start","id":"a"}),
        json!({"action":"start","id":"a","authorizeGeoaiDev":false,"env":{"GIS_SCIENTIFIC_MEMORY_TIER_GIB":"6"}}),
        json!({"action":"gis-doctor","mode":"native","doctorSnapshot":"/tmp/forged"}),
        json!({"action":"probe","model":"flash","apiKey":"fixture"}),
        json!({"action":"configure","policy":{"directory":"/signed/version","rates":{},"apiKey":"fixture"}}),
        json!({"action":"init-credential","key":"fixture"}),
        json!({"action":"update-policy","expectedRevision":digest,"policy":{"rates":{}}}),
        json!({"action":"update-policy","expectedRevision":digest,"policy":{"directory":"/signed/version"}}),
        json!({"action":"switch-packs","id":"a","packs":[],"wait":true}),
        json!({"action":"operation-status","operationId":"fixture","url":"http://127.0.0.1:1"}),
        json!({"action":"take-workbench-reload","operationId":"f0be490a-cc58-4c3d-8a75-f908b24eceed"}),
        json!({"action":"list","path":"/"}),
        json!({"action":"stop"}),
    ] {
        assert!(serde_json::from_value::<Request>(message).is_err());
    }
}

#[test]
fn policy_cas_and_lightweight_status() {
    let scratch = tempfile::tempdir().unwrap();
    let root = scratch.path().join("root");
    fs::create_dir(&root).unwrap();
    let trusted = scratch.path().join("trusted");
    build(&trusted, "test-build", None);
    let rates = json!({
        "deepseek-flash":{"context":100,"input":1,"output":2},
        "deepseek-v4-pro":{"context":200,"input":3,"output":4}
    });
    // A broken release pin fails inventory verification while lightweight status still works.
    let policy = json!({"rates":rates,"directory":root.join("absent"),"digest":"02".repeat(32),"budgetCap":900});
    fs::write(root.join("policy.json"), policy.to_string()).unwrap();
    let mut core = spawn_test(&trusted, &root).unwrap();
    let status = data(&mut core, json!({"action":"status"}));
    assert_eq!(status["running"], json!([]));
    assert!(status.get("packOptions").is_none());
    assert!(status.get("releaseCandidates").is_none());
    assert!(data(&mut core, json!({"action":"get-policy"}))["policy"]
        .get("directory")
        .is_none());
    assert!(!status.to_string().contains("absent"));
    let before = data(&mut core, json!({"action":"get-policy"}));
    assert_eq!(before["policy"]["rates"], rates);
    let patch = json!({"probeTimeoutMs":1500,"startupTimeoutMs":9000,"concurrency":2,"minBytes":0});
    let update =
        json!({"action":"update-policy","expectedRevision":before["revision"],"policy":patch});
    let updated = data(&mut core, update.clone());
    assert_eq!(updated["effectScope"], "launcher-restart");
    assert_ne!(updated["revision"], before["revision"]);
    for (key, value) in patch.as_object().unwrap() {
        assert_eq!(updated["policy"][key], *value);
    }
    assert_eq!(updated["policy"]["rates"], rates);
    assert_eq!(updated["policy"]["budgetCap"], 900);
    assert_eq!(error(&mut core, update), "POLICY_REVISION_MISMATCH");
    assert_eq!(
        data(&mut core, json!({"action":"status"}))["usage"]["fullLauncherRestartRequired"],
        true
    );
    core.shutdown().unwrap();
}

#[test]
fn release_candidates_are_scoped_to_the_current_inventory() {
    let scratch = tempfile::tempdir().unwrap();
    let trusted = scratch.path().join("trusted");
    mock(
        &trusted,
        r#"
        import {createInterface} from 'node:readline'
        import {join} from 'node:path'
        const digest = 'ab'.repeat(32), directory = join(process.argv[2], 'private-release')
        let refreshes = 0, configs = 0
        for await (const line of createInterface({input:process.stdin})) {
          const {action,policy} = JSON.parse(line)
          if (action === 'shutdown') break
          let result
          if (action === 'list') result = {
            selected:null, instances:[], runtimePath:directory,
            releaseCandidates: ++refreshes === 3 ? [] : [{directory,digest,version:'15.0',source:'sibling',key:directory}],
            packOptions:[{id:'gis-pack-vector-data',kind:'core',requiresSeparateAuthorization:false,location:directory}]
          }
          if (action === 'configure') {
            configs++
            result = {configured: policy.directory === directory && policy.digest === digest && policy.candidateId === undefined}
          }
          if (action === 'usage') result = configs
          console.log(JSON.stringify({result}))
        }
    "#,
    );
    let mut core = spawn_test(&trusted, scratch.path()).unwrap();
    let list = data(&mut core, json!({"action":"list"}));
    let first = &list["releaseCandidates"][0];
    let id = first["candidateId"].as_str().unwrap();
    assert_eq!(
        first,
        &json!({"candidateId":id,"digest":"ab".repeat(32),"version":"15.0","source":"sibling"})
    );
    assert_eq!(
        list["packOptions"],
        json!([{"id":"gis-pack-vector-data","kind":"core","requiresSeparateAuthorization":false}])
    );
    assert!(!list.to_string().contains("private-release"));
    let configure = |id: &str| json!({"action":"configure","policy":{"candidateId":id,"rates":{},"budgetCap":null}});
    assert_eq!(
        error(&mut core, configure("unknown")),
        "RELEASE_CANDIDATE_UNAVAILABLE"
    );
    assert_eq!(
        data(&mut core, json!({"action":"list"}))["releaseCandidates"][0]["candidateId"],
        id
    );
    assert_eq!(
        data(&mut core, json!({"action":"list"}))["releaseCandidates"],
        json!([])
    );
    assert_eq!(
        error(&mut core, configure(id)),
        "RELEASE_CANDIDATE_UNAVAILABLE"
    );
    let fresh = data(&mut core, json!({"action":"list"}));
    let fresh = fresh["releaseCandidates"][0]["candidateId"]
        .as_str()
        .unwrap();
    assert_ne!(id, fresh);
    assert_eq!(
        data(&mut core, configure(fresh)),
        json!({"configured":true})
    );
    assert_eq!(
        error(&mut core, configure(fresh)),
        "RELEASE_CANDIDATE_UNAVAILABLE"
    );
    assert_eq!(data(&mut core, json!({"action":"usage"})), 1);
    core.shutdown().unwrap();
}

#[test]
fn switch_can_be_polled_and_reloads_the_replacement_workbench() {
    assert_workbench_reload("completed", None);
}

#[test]
fn rollback_reloads_the_restored_workbench() {
    assert_workbench_reload("rolled-back", Some("TARGET_START_FAILED"));
}

fn assert_workbench_reload(terminal: &str, reason: Option<&str>) {
    let scratch = tempfile::tempdir().unwrap();
    let trusted = scratch.path().join("trusted");
    mock(
        &trusted,
        r#"
        import {createInterface} from 'node:readline'
        import {existsSync,readFileSync} from 'node:fs'
        import {join} from 'node:path'
        const operationId = 'f0be490a-cc58-4c3d-8a75-f908b24eceed'
        const ready = join(process.argv[2], 'allow-completion')
        const privateFields = {token:'fixture-token',key:'fixture-key',path:ready,
          url:'http://127.0.0.1:1/?token=fixture-token',cookie:'fixture-cookie'}
        let switching = false
        let terminalPolled = false
        let taken = false
        for await (const line of createInterface({input:process.stdin})) {
          const {action,id,packs,authorizeGeoaiDev,operationId:requested} = JSON.parse(line)
          if (action === 'shutdown') break
          const reply = (result) => console.log(JSON.stringify({result}))
          if (action === 'status') reply({running:['city'],...privateFields})
          else if (action === 'preview-pack-switch' && id === 'city' && !authorizeGeoaiDev && !switching)
            reply({allowed:true,addedPacks:packs,warnings:['WORKFLOW_APPROVALS_STALE'],...privateFields})
          else if (action === 'switch-packs' && id === 'city' && !authorizeGeoaiDev) {
            switching = true
            reply({operationId,state:'pending',...privateFields})
          } else if (action === 'operation-status' && requested === operationId && switching) {
            const outcome = existsSync(ready) ? JSON.parse(readFileSync(ready, 'utf8')) : null
            terminalPolled = outcome !== null
            reply({operationId,state:outcome?.state ?? 'starting',reason:outcome?.reason ?? ready,...privateFields})
          } else if (action === 'take-workbench-reload' && requested === operationId && terminalPolled
              && process.env.GIS_LAUNCHER_NATIVE_PIPE === '1') {
            const {url} = JSON.parse(readFileSync(ready, 'utf8'))
            reply(taken ? null : {id:'city',url,token:'fixture-reload-grant',path:ready})
            taken = true
          } else console.log(JSON.stringify({error:'UNEXPECTED_ACTION'}))
        }
    "#,
    );
    let mut core = spawn_test(&trusted, scratch.path()).unwrap();
    let packs = json!(["gis-pack-vector-data"]);
    let preview = json!({"action":"preview-pack-switch","id":"city","packs":packs});
    assert_eq!(
        data(&mut core, preview.clone()),
        json!({"allowed":true,"addedPacks":packs,"warnings":["WORKFLOW_APPROVALS_STALE"]})
    );
    let mut switch = preview;
    switch["action"] = json!("switch-packs");
    let operation_id = "f0be490a-cc58-4c3d-8a75-f908b24eceed";
    assert_eq!(
        data(&mut core, switch),
        json!({"operationId":operation_id,"state":"pending"})
    );
    let poll = json!({"action":"operation-status","operationId":operation_id});
    assert_eq!(
        data(&mut core, poll.clone()),
        json!({"operationId":operation_id,"state":"starting"})
    );
    assert_eq!(
        data(&mut core, json!({"action":"status"})),
        json!({"running":["city"]})
    );
    assert_eq!(
        error(
            &mut core,
            json!({"action":"operation-status","operationId":"not-a-uuid"})
        ),
        "INVALID_OPERATION_ID"
    );
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    fs::write(
        scratch.path().join("allow-completion"),
        json!({"state":terminal,"reason":reason,"url":url}).to_string(),
    )
    .unwrap();
    let Reply::Reload { id, grant, status } = core
        .call(serde_json::from_value(poll.clone()).unwrap())
        .unwrap()
    else {
        panic!("expected native workbench reload");
    };
    let mut expected = json!({"operationId":operation_id,"state":terminal});
    if let Some(reason) = reason {
        expected["reason"] = json!(reason);
    }
    assert_eq!(id, "city");
    assert_eq!(status, expected);
    let server = std::thread::spawn(move || {
        workbench_exchange(listener, "fixture-reload-grant", "./");
    });
    let (clean_url, cookie) = grant.authorize().unwrap();
    assert_eq!(clean_url, format!("{url}/"));
    assert_eq!(cookie, "fixture=session; Path=/; HttpOnly");
    server.join().unwrap();
    assert_eq!(data(&mut core, poll), expected);
    core.shutdown().unwrap();
}

#[test]
fn workbench_reload_read_requires_the_native_serve_pipe() {
    let scratch = tempfile::tempdir().unwrap();
    let trusted = scratch.path().join("trusted");
    build(&trusted, "test-build", None);
    let root = scratch.path().join("core");
    let operation_id = "f0be490a-cc58-4c3d-8a75-f908b24eceed";
    let mut command = Command::new("node");
    command
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .arg(trusted.join("packages/gis/launcher-core/src/cli.ts"))
        .arg(&root);
    let output = command
        .env("GIS_LAUNCHER_NATIVE_PIPE", "1")
        .arg("take-workbench-reload")
        .arg(json!({"operationId":operation_id}).to_string())
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(output.stdout.is_empty());
    assert_eq!(
        serde_json::from_slice::<Value>(&output.stderr).unwrap(),
        json!({"error":"PRIVATE_PIPES_REQUIRED"})
    );

    for (native, expected) in [("0", "PRIVATE_PIPES_REQUIRED"), ("1", "OPERATION_NOT_FOUND")] {
        let mut child = Command::new("node")
            .env_remove("NODE_OPTIONS")
            .env_remove("NODE_PATH")
            .env("GIS_LAUNCHER_NATIVE_PIPE", native)
            .arg(trusted.join("packages/gis/launcher-core/src/cli.ts"))
            .arg(&root)
            .arg("serve")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        writeln!(
            child.stdin.take().unwrap(),
            "{}",
            json!({"action":"take-workbench-reload","operationId":operation_id})
        )
        .unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(output.status.success());
        assert!(output.stderr.is_empty());
        assert_eq!(
            serde_json::from_slice::<Value>(&output.stdout).unwrap(),
            json!({"error":expected})
        );
    }
}

#[test]
fn credential_dispatch_uses_only_the_pipe_and_redacts_the_result() {
    let scratch = tempfile::tempdir().unwrap();
    let trusted = scratch.path().join("trusted");
    mock(
        &trusted,
        r#"
        import {createInterface} from 'node:readline'
        const key = 'FAKE-CREDENTIAL-"\\'
        let configured = false
        for await (const line of createInterface({input:process.stdin})) {
          const request = JSON.parse(line)
          if (request.action === 'shutdown') break
          if (request.action === 'init-credential') {
            if (request.key !== key || process.argv.some(arg => arg.includes(key)) || Object.values(process.env).includes(key)) {
              console.log(JSON.stringify({error:request.key}))
              continue
            }
            if (configured) {
              console.log(JSON.stringify({error:'PRIVATE_FIXTURE_KEY'}))
              continue
            }
            configured = true
          }
          console.error(key)
          console.log(JSON.stringify({result:{
            status:configured ? 'configured' : 'missing', backend:'secret-service', remediation:key, key
          }}))
        }
    "#,
    );
    let mut core = spawn_test(&trusted, scratch.path()).unwrap();
    let status = json!({"action":"credential-status"});
    assert_eq!(
        data(&mut core, status.clone()),
        json!({"status":"missing","backend":"secret-service",
        "remediation":"Enter the DeepSeek API key using the native launcher setup."})
    );
    assert_eq!(
        error(&mut core, json!({"action":"init-credential"})),
        "NATIVE_CREDENTIAL_PROMPT_REQUIRED"
    );
    let secret = || {
        CredentialInput::from_bytes(b"FAKE-CREDENTIAL-\"\\".to_vec())
            .ok()
            .unwrap()
    };
    let configured = json!({"status":"configured","backend":"secret-service","remediation":null});
    assert_eq!(core.initialize_credential(secret()).unwrap(), configured);
    assert_eq!(data(&mut core, status), configured);
    assert_eq!(
        core.initialize_credential(secret()).unwrap_err(),
        "CHECK_NATIVE_CREDENTIAL"
    );
    assert!(CredentialInput::from_bytes(b"invalid\nkey".to_vec()).is_err());
    core.shutdown().unwrap();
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
          const result = action === 'status' ? {instances:[{id:'a',packs:['gis-pack-workbench-all']}]} :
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

fn signed_install() -> (tempfile::TempDir, PathBuf, PathBuf) {
    let scratch = tempfile::tempdir().unwrap();
    let root = scratch.path().join("root");
    fs::create_dir(&root).unwrap();
    let directory = PathBuf::from(env::var_os("GIS_TEST_INSTALLED").unwrap());
    let policy = json!({"directory":directory,
        "rates":{"deepseek-flash":{"context":1048576,"input":1,"output":2}}});
    fs::write(root.join("policy.json"), policy.to_string()).unwrap();
    (scratch, root, directory)
}

#[test]
#[ignore = "Linux: requires GIS_TEST_INSTALLED and the bundled production runtime"]
fn signed_release_rejects_dev_install() {
    let (scratch, root, _) = signed_install();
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
}

#[test]
#[ignore = "Linux: requires GIS_TEST_INSTALLED pointing to an installed dev-test version"]
fn signed_launch_stop_and_exit_while_running() {
    let (scratch, root, directory) = signed_install();
    let trusted = scratch.path().join("trusted-test");
    build(&trusted, "test-build", None);
    let digest = node(
        &trusted.join("scripts/gis-pack/sign.mjs"),
        &["test-verify".as_ref(), directory.as_os_str()],
    );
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
        let Reply::Open { grant, .. } = core
            .call(Request::Start {
                id: "city".into(),
                grant: false,
            })
            .unwrap()
        else {
            panic!("missing workbench")
        };
        let (url, cookie) = grant.authorize().unwrap();
        let address = url
            .strip_prefix("http://")
            .unwrap()
            .strip_suffix('/')
            .unwrap();
        assert!(address.starts_with("127.0.0.1:"));
        assert!(cookie.starts_with("dsh-auth-") && cookie.contains("; HttpOnly;"));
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

#[test]
fn workbench_authorizes_natively_with_a_clean_navigation_url() {
    let scratch = tempfile::tempdir().unwrap();
    let trusted = scratch.path().join("trusted");
    mock(
        &trusted,
        r#"
        import {createInterface} from 'node:readline'
        import {readFileSync} from 'node:fs'
        import {join} from 'node:path'
        for await (const line of createInterface({input:process.stdin})) {
          const {action,id} = JSON.parse(line)
          if (action === 'shutdown') break
          const result = action === 'status' ? {instances:[{id:'city',packs:['gis-pack-vector-data']}]} :
            {id,url:readFileSync(join(process.argv[2], 'workbench'), 'utf8'),token:'fixture-workbench-grant'}
          console.log(JSON.stringify({result}))
        }
    "#,
    );
    let mut core = spawn_test(&trusted, scratch.path()).unwrap();
    for location in [
        "./",
        "http://example.invalid/",
        "./?token=fixture-workbench-grant",
    ] {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        fs::write(scratch.path().join("workbench"), &url).unwrap();
        let server = std::thread::spawn(move || {
            workbench_exchange(listener, "fixture-workbench-grant", location);
        });
        let Reply::Open { grant, .. } = core
            .call(Request::Start {
                id: "city".into(),
                grant: false,
            })
            .unwrap()
        else {
            panic!("expected native workbench grant");
        };
        let authorized = grant.authorize();
        if location == "./" {
            let (clean_url, cookie) = authorized.unwrap();
            assert_eq!(clean_url, format!("{url}/"));
            assert_eq!(cookie, "fixture=session; Path=/; HttpOnly");
        } else {
            assert_eq!(authorized.unwrap_err(), "INVALID_WORKBENCH");
        }
        server.join().unwrap();
    }
    core.shutdown().unwrap();
}

fn workbench_exchange(listener: TcpListener, token: &str, location: &str) {
    let (mut socket, _) = listener.accept().unwrap();
    socket
        .set_read_timeout(Some(std::time::Duration::from_secs(5)))
        .unwrap();
    let mut input = BufReader::new(&mut socket);
    let mut line = String::new();
    input.read_line(&mut line).unwrap();
    assert_eq!(line, format!("GET /?token={token} HTTP/1.1\r\n"));
    loop {
        line.clear();
        assert_ne!(input.read_line(&mut line).unwrap(), 0);
        if line == "\r\n" {
            break;
        }
    }
    write!(socket, "HTTP/1.1 303 See Other\r\nLocation: {location}\r\nSet-Cookie: fixture=session; Path=/; HttpOnly\r\nContent-Length: 0\r\n\r\n").unwrap();
}
