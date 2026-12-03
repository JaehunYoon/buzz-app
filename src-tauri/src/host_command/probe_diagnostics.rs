//! Observations for the shutdown test only; no observer or extra waits in app builds.
use std::sync::{Arc, Mutex};

#[derive(Debug, Default)]
pub(super) struct ProbeDiagnostics {
    pub published_group: Option<i32>,
    pub kill: Option<(i32, i32, Option<i32>)>, // PGID, return value, errno on failure
    pub stdout_read: Option<Result<usize, String>>,
    pub wait_started: bool,
    pub cleanup_started: bool,
    pub child_wait: Option<Result<std::process::ExitStatus, String>>,
}

tokio::task_local! {
    pub(super) static OBSERVATIONS: Arc<Mutex<ProbeDiagnostics>>;
}

pub(super) fn observe(update: impl FnOnce(&mut ProbeDiagnostics)) {
    let _ = OBSERVATIONS.try_with(|state| update(&mut state.lock().unwrap()));
}

pub(super) fn killed(process_id: i32, result: i32) {
    // Capture errno before the observer does anything else. A successful kill
    // says the signal was sent, not that every process has exited.
    let errno = (result == -1).then(|| std::io::Error::last_os_error().raw_os_error());
    observe(|state| state.kill = Some((process_id, result, errno.flatten())));
}

pub(super) async fn report_and_abort<T>(
    probe: &mut tokio::task::JoinHandle<T>,
    state: &Mutex<ProbeDiagnostics>,
    group: &std::sync::atomic::AtomicI32,
) {
    eprintln!(
        "login-shell probe before cleanup: {:#?}; current group={}",
        state.lock().unwrap(),
        group.load(std::sync::atomic::Ordering::SeqCst),
    );
    // No environment, arguments, or probe output. Include all process names so
    // a child that left the original group can still be found by PID/PPID.
    // Do not waitpid here: Tokio owns the child's exit status.
    let snapshot = tokio::time::timeout(
        std::time::Duration::from_secs(1),
        tokio::process::Command::new("/bin/ps")
            .args(["-axo", "pid=,ppid=,pgid=,stat=,comm="])
            .kill_on_drop(true)
            .output(),
    )
    .await;
    match snapshot {
        Ok(Ok(output)) => eprintln!(
            "ps PID PPID PGID STAT COMMAND ({}):\n{}",
            output.status,
            String::from_utf8_lossy(&output.stdout),
        ),
        other => eprintln!("could not snapshot processes: {other:?}"),
    }
    probe.abort();
    let result = probe.await;
    eprintln!(
        "login-shell probe cleanup: task={}, group={}, final observations={:#?}",
        match result {
            Ok(_) => "completed before abort".to_owned(),
            Err(error) => error.to_string(),
        },
        group.load(std::sync::atomic::Ordering::SeqCst),
        state.lock().unwrap(),
    );
}
