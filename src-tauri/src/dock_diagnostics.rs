//! Local snapshot of the current app-side Dock unread calculation.
use serde::{Deserialize, Serialize};

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
enum ReportStatus {
    Inactive,
    Loading,
    Ready,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
enum ManualUnread {
    None,
    LocalOnly,
    Remote,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Contributor {
    channel_id: String,
    muted: bool,
    unread: Option<u32>,
    attention: Option<u32>,
    thread_count: u32,
    marked_count: u32,
    manual: ManualUnread,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct UnreadReport {
    status: ReportStatus,
    total: u32,
    contributors: Vec<Contributor>,
}

#[tauri::command]
pub(crate) async fn dock_diagnostics_save<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
    report: UnreadReport,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Dock diagnostics belong to the main window".into());
    }
    #[cfg(target_os = "macos")]
    {
        use tauri::Manager;
        let app = window.app_handle();
        let directory = app
            .path()
            .app_log_dir()
            .map_err(|error| error.to_string())?;
        let version = app.package_info().version.to_string();
        tauri::async_runtime::spawn_blocking(move || save_diagnostics(&directory, &version, report))
            .await
            .map_err(|error| error.to_string())?
            .map_err(|error| error.to_string())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = report;
        Err("Dock diagnostics are only available on macOS".into())
    }
}

#[cfg(target_os = "macos")]
fn save_diagnostics(
    directory: &std::path::Path,
    version: &str,
    report: UnreadReport,
) -> std::io::Result<()> {
    if report.contributors.len() > 64
        || (report.total as usize) < report.contributors.len()
        || (!matches!(report.status, ReportStatus::Ready) && report.total != 0)
        || report.contributors.iter().any(|entry| {
            entry.channel_id.is_empty()
                || entry.channel_id.len() > 256
                || !entry
                    .channel_id
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
        })
    {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "Invalid Dock diagnostics report",
        ));
    }
    std::fs::create_dir_all(directory)?;
    // NamedTempFile is private and persist replaces the previous complete report.
    let mut file = tempfile::NamedTempFile::new_in(directory)?;
    let captured = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(std::io::Error::other)?
        .as_secs();
    serde_json::to_writer(
        file.as_file_mut(),
        &serde_json::json!({
            "version": version,
            "process": std::process::id(),
            "captured": captured,
            "report": report,
        }),
    )?;
    file.persist(directory.join("dock-unread.json"))?;
    Ok(())
}

#[cfg(all(test, target_os = "macos"))]
mod diagnostics_tests {
    use tauri::{
        ipc::{CallbackFn, InvokeBody},
        test::{get_ipc_response, mock_builder, INVOKE_KEY},
        webview::InvokeRequest,
        Manager, WebviewWindowBuilder,
    };

    #[test]
    fn writes_current_contributors_through_desktop_ipc() {
        let directory = tempfile::tempdir().unwrap();
        let mut context = crate::app_context();
        // Redirect the real platform log path without changing process-wide HOME.
        context.config_mut().identifier = directory.path().to_string_lossy().into_owned();
        let app = mock_builder()
            .invoke_handler(crate::commands())
            .build(context)
            .unwrap();
        assert_eq!(app.path().app_log_dir().unwrap(), directory.path());
        let view = WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        let path = directory.path().join("dock-unread.json");

        for ids in [&["first", "second"][..], &["second"], &[]] {
            let contributors: Vec<_> = ids
                .iter()
                .map(|id| {
                    serde_json::json!({
                        "channelId": id,
                        "muted": true,
                        "unread": 2,
                        "attention": 1,
                        "threadCount": 1,
                        "markedCount": 0,
                        "manual": "none"
                    })
                })
                .collect();
            let status = if ids.is_empty() { "inactive" } else { "ready" };
            let report = serde_json::json!({
                "status": status,
                "total": ids.len(),
                "contributors": contributors,
            });
            get_ipc_response(
                &view,
                InvokeRequest {
                    cmd: "dock_diagnostics_save".into(),
                    callback: CallbackFn(0),
                    error: CallbackFn(1),
                    url: view.url().unwrap(),
                    body: InvokeBody::Json(serde_json::json!({ "report": report })),
                    headers: Default::default(),
                    invoke_key: INVOKE_KEY.into(),
                },
            )
            .unwrap();
            let file: serde_json::Value =
                serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
            assert_eq!(file["report"], report);
            assert_eq!(file["process"], std::process::id());
        }
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
}
