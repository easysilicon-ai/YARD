#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod jobs;
use jobs::{AdapterClient, JobManager, JobSnapshot};
use std::path::PathBuf;
use tauri::Manager;

#[tauri::command]
async fn yard_rpc(
    request: serde_json::Value,
    state: tauri::State<'_, AdapterClient>,
) -> Result<serde_json::Value, String> {
    if std::env::var("YARD_SMOKE_REPORT").is_ok() {
        eprintln!("Yard RPC: {}", request["action"]);
    }
    let adapter = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || adapter.call(request))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
fn yard_job_start(
    request: serde_json::Value,
    state: tauri::State<'_, JobManager>,
) -> Result<String, String> {
    state.start(request)
}

#[tauri::command]
fn yard_job_status(id: String, state: tauri::State<'_, JobManager>) -> Result<JobSnapshot, String> {
    state.status(&id)
}

#[tauri::command]
fn yard_job_cancel(id: String, state: tauri::State<'_, JobManager>) -> Result<JobSnapshot, String> {
    state.cancel(&id)
}
#[tauri::command]
fn yard_smoke_report(report: serde_json::Value) -> Result<(), String> {
    let path = std::env::var("YARD_SMOKE_REPORT").map_err(|_| "Smoke reporting is disabled")?;
    std::fs::write(
        path,
        serde_json::to_vec_pretty(&report).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())
}
fn main() {
    tauri::Builder::default()
        .setup(|app| {
            let dev = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../scripts/yard.py");
            let sidecar_name = if cfg!(windows) { "yard-adapter.exe" } else { "yard-adapter" };
            let sidecar = std::env::current_exe()?
                .parent()
                .ok_or("Yard executable has no parent directory")?
                .join(sidecar_name);
            let path = if sidecar.exists() { sidecar } else { dev };
            app.manage(AdapterClient::new(path.clone()));
            app.manage(JobManager::new(path));
            if std::env::var("YARD_HEADLESS").is_err() {
                if let Some(window) = app.get_webview_window("main") {
                    window.show()?;
                    window.set_focus()?;
                }
            } else if let Some(window) = app.get_webview_window("main") {
                window.hide()?;
            }
            if std::env::var("YARD_SMOKE_REPORT").is_ok() {
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    for _ in 0..24 {
                        std::thread::sleep(std::time::Duration::from_secs(5));
                        if let Some(window) = handle.get_webview_window("main") {
                            let script = include_str!("../../integration/native-smoke.js");
                            let _ = window.eval(script);
                        }
                    }
                });
            }
            Ok(())
        })
        .on_page_load(|window, payload| {
            if std::env::var("YARD_SMOKE_REPORT").is_ok() { eprintln!("Yard page event {:?}: {}", payload.event(), payload.url()); }
            if payload.event() == tauri::webview::PageLoadEvent::Finished {
                if let Some(project) = std::env::args().skip(1).find(|arg| arg.ends_with(".json") || arg.ends_with(".sqlite") || arg.ends_with(".db")) {
                    let encoded = serde_json::to_string(&project).unwrap();
                    let script = format!("(() => {{ const timer = setInterval(() => {{ const input = document.getElementById('manifest'); if(input) {{ clearInterval(timer); input.value = {encoded}; document.getElementById('open').click(); }} }}, 100); }})()");
                    if let Err(error) = window.eval(&script) { eprintln!("Yard startup script: {error}"); }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            yard_rpc,
            yard_job_start,
            yard_job_status,
            yard_job_cancel,
            yard_smoke_report
        ])
        .run(tauri::generate_context!()).expect("Yard desktop failed");
}
