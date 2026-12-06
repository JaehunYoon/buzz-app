//! Recovers the main window after its web content process ends.
//!
//! A reload in place starts a new page in a host that still holds the state of
//! the page that ended, and the app does not fully recover from that: agents
//! stopped replying until Buzz was restarted. A restart gives the new page the
//! same start as opening Buzz, so the main window restarts the app instead.
//! A page that ends soon after it started only reloads, so a page that cannot
//! stay up does not restart Buzz in a loop.

use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};
use tauri::Manager;

/// How long the main page must have run before its end restarts Buzz.
const RESTART_AFTER: Duration = Duration::from_secs(120);

static STARTED: Mutex<Option<Instant>> = Mutex::new(None);

#[derive(Debug, PartialEq, Eq)]
enum Recovery {
    Restart,
    Reload,
}

/// Notes that the main page started loading.
pub(crate) fn started() {
    *STARTED.lock().unwrap_or_else(PoisonError::into_inner) = Some(Instant::now());
}

/// Handles the end of a webview's web content process.
pub(crate) fn terminated<R: tauri::Runtime>(webview: &tauri::Webview<R>) {
    let main = webview.label() == "main";
    let started = *STARTED.lock().unwrap_or_else(PoisonError::into_inner);
    match recovery(main, started, Instant::now()) {
        Recovery::Restart => crate::relaunch::request(webview.app_handle()),
        Recovery::Reload => {
            if webview.reload().is_err() {
                eprintln!("Could not reload a webview after its web process ended");
            }
        }
    }
}

fn recovery(main: bool, started: Option<Instant>, now: Instant) -> Recovery {
    match started {
        Some(started) if main && now.saturating_duration_since(started) >= RESTART_AFTER => {
            Recovery::Restart
        }
        _ => Recovery::Reload,
    }
}

#[cfg(test)]
mod tests {
    use super::{recovery, Recovery, RESTART_AFTER};
    use std::time::{Duration, Instant};

    #[test]
    fn restarts_after_a_main_page_that_ran_for_a_while_ends() {
        let now = Instant::now();
        let started = now.checked_sub(RESTART_AFTER).unwrap();
        assert_eq!(recovery(true, Some(started), now), Recovery::Restart);
        let started = now.checked_sub(Duration::from_secs(9 * 60 * 60)).unwrap();
        assert_eq!(recovery(true, Some(started), now), Recovery::Restart);
    }

    #[test]
    fn reloads_a_main_page_that_ended_soon_after_it_started() {
        let now = Instant::now();
        let started = now
            .checked_sub(RESTART_AFTER - Duration::from_secs(1))
            .unwrap();
        assert_eq!(recovery(true, Some(started), now), Recovery::Reload);
        assert_eq!(recovery(true, None, now), Recovery::Reload);
    }

    #[test]
    fn reloads_other_webviews() {
        let now = Instant::now();
        let started = now.checked_sub(Duration::from_secs(9 * 60 * 60)).unwrap();
        assert_eq!(recovery(false, Some(started), now), Recovery::Reload);
    }
}
