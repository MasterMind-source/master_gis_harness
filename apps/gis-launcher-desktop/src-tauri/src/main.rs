//! Local launcher window and unprivileged workbench windows. Only the main window can call core.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use gis_launcher_ipc::{Core, CredentialInput, Locations, Reply, Request, WorkbenchGrant};
use serde_json::{json, Value};
use std::{env, path::PathBuf, sync::Mutex};
use tauri::{
    webview::Cookie, AppHandle, Manager, RunEvent, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    WindowEvent,
};

struct Host {
    core: Mutex<Result<Core, String>>,
    dispatch: tauri::async_runtime::Mutex<()>,
    credential_prompt: Mutex<()>,
}

impl Host {
    fn with_core<T>(&self, run: impl FnOnce(&mut Core) -> Result<T, String>) -> Result<T, String> {
        let mut guard = self.core.lock().map_err(|_| "IPC_UNAVAILABLE")?;
        run(guard.as_mut().map_err(|code| code.clone())?)
    }

    fn shutdown(&self) {
        let mut guard = self.core.lock().unwrap_or_else(|error| error.into_inner());
        if let Ok(core) = guard.as_mut() {
            if core.shutdown().is_err() {
                eprintln!("GIS cleanup uncertain. Check instance logs before restarting.");
            }
        }
    }
}

fn connect(app: &AppHandle) -> Result<Core, String> {
    let locations = Locations {
        resources: app.path().resource_dir().ok(),
        sibling: env::current_exe().ok().and_then(|path| path.parent().map(PathBuf::from)),
        system_data: app.path().app_data_dir().ok(),
    };
    let root = match env::var_os("GIS_LAUNCHER_ROOT") {
        Some(path) => PathBuf::from(path),
        None => app
            .path()
            .app_local_data_dir()
            .map_err(|_| "CHECK_LAUNCHER_PATHS")?
            .join("core"),
    };
    let digest = option_env!("GIS_LAUNCHER_BUILD_SHA256").ok_or("CHECK_LAUNCHER_PATHS")?;
    Core::discover(
        option_env!("GIS_LAUNCHER_BUILD_DIR").map(PathBuf::from),
        &locations,
        &root,
        digest,
    )
}

fn open_workbench(app: &AppHandle, id: &str, grant: WorkbenchGrant) -> Result<(), ()> {
    let (url, header) = grant.authorize().map_err(|_| ())?;
    let url = tauri::Url::parse(&url).map_err(|_| ())?;
    let mut cookie = Cookie::parse(header).map_err(|_| ())?;
    if cookie.http_only() != Some(true) || cookie.path() != Some("/") || cookie.domain().is_some() {
        return Err(());
    }
    cookie.set_domain("127.0.0.1");
    let origin = url.origin();
    let blank = tauri::Url::parse("about:blank").map_err(|_| ())?;
    let label = format!("workbench-{id}");
    if let Some(old) = app.get_webview_window(&label) {
        old.destroy().map_err(|_| ())?;
    }
    let view = WebviewWindowBuilder::new(app, label, WebviewUrl::External(blank.clone()))
        .title(format!("GIS · {id}"))
        .inner_size(1200.0, 850.0)
        .incognito(true)
        .visible(false)
        .on_navigation(move |next| next == &blank || next.origin() == origin)
        .build()
        .map_err(|_| ())?;
    let loaded = (|| {
        view.set_cookie(cookie.clone()).map_err(|_| ())?;
        if !view
            .cookies_for_url(url.clone())
            .map_err(|_| ())?
            .iter()
            .any(|stored| {
                stored.name() == cookie.name()
                    && stored.value() == cookie.value()
                    && stored.http_only() == Some(true)
            })
        {
            return Err(());
        }
        view.navigate(url).map_err(|_| ())?;
        view.show().map_err(|_| ())
    })();
    if loaded.is_err() {
        view.destroy().map_err(|_| ())?;
    }
    loaded
}

#[tauri::command]
async fn launcher(window: WebviewWindow, request: Request) -> Result<Value, String> {
    if window.label() != "main" {
        return Err("ACCESS_DENIED".into());
    }
    let app = window.app_handle().clone();
    if matches!(request, Request::InitCredential {}) {
        return tauri::async_runtime::spawn_blocking(move || {
            let host = app.state::<Host>();
            let _prompt = host
                .credential_prompt
                .try_lock()
                .map_err(|_| "CREDENTIAL_PROMPT_BUSY")?;
            host.with_core(|_| Ok(()))?;
            let secret = CredentialInput::prompt()?;
            host.with_core(|core| core.initialize_credential(secret))
        })
        .await
        .map_err(|_| "IPC_UNAVAILABLE")?;
    }
    let host = app.state::<Host>();
    let _dispatch = host.dispatch.lock().await;
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let host = app.state::<Host>();
        let closing = match &request {
            Request::Stop { id } => Some(format!("workbench-{id}")),
            _ => None,
        };
        match host.with_core(|core| core.call(request))? {
            Reply::Open { id, grant } => {
                if open_workbench(&app, &id, grant).is_err() {
                    host.with_core(|core| core.call(Request::Stop { id }))?;
                    return Err("WORKBENCH_FAILED".to_owned());
                }
                Ok(json!({"id": id}))
            }
            Reply::Reload { id, grant, status } => {
                // The switch is already committed. A window failure leaves the active host available.
                open_workbench(&app, &id, grant).map_err(|_| "WORKBENCH_RELOAD_FAILED")?;
                Ok(status)
            }
            Reply::Data(result) => {
                if let Some(view) = closing.and_then(|label| app.get_webview_window(&label)) {
                    view.destroy().map_err(|_| "CLOSE_VIEW")?;
                }
                Ok(result)
            }
        }
    })
    .await
    .map_err(|_| "IPC_UNAVAILABLE")?
}

fn main() {
    let app = tauri::Builder::default()
        .setup(|app| {
            app.manage(Host {
                core: Mutex::new(connect(app.handle())),
                dispatch: tauri::async_runtime::Mutex::new(()),
                credential_prompt: Mutex::new(()),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![launcher])
        .build(tauri::generate_context!())
        .expect("Cannot initialize GIS Launcher");
    app.run(|app, event| match event {
        RunEvent::WindowEvent {
            label,
            event: WindowEvent::Destroyed,
            ..
        } if label == "main" => app.exit(0),
        RunEvent::ExitRequested { .. } | RunEvent::Exit => app.state::<Host>().shutdown(),
        _ => {}
    });
}
