//! Saved plugin credentials, owned natively: at most one isolated entry form,
//! and a few workers that own every vault operation until it really returns.
//!
//! The main view may ask for a slot's state, open its form, clear it or reset
//! this identity's credentials. Only the current form's own webview may read
//! its context, save or cancel. A form saves only while it is still current:
//! the check runs under the session's gate around the vault file's actual
//! rename, so anything that retires the form first wins, and once the rename
//! has happened nothing pretends to undo it.
//!
//! A plugin's credential request keeps its own place, one of a few, and the
//! vault's read locks until it has really ended; it takes a worker's place
//! only while it runs blocking work. It is handed to the network and answered
//! only while nothing has retired it. Retirement after the handoff stops
//! waiting for the response and drops it; it can't recall the request.

use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::Duration;

use tokio::sync::watch;

use buzzodz_plugins::secret_slots::SecretSlot;
use buzzodz_plugins::secret_vault::{self, Fingerprint, Retained, SlotState, Vault};
use buzzodz_plugins::{CredentialTarget, Manager, Retire};
use serde::Serialize;
use zeroize::Zeroizing;

use crate::identity::IdentityHost;
use crate::PluginManager;
use tauri::{Manager as _, Runtime, Webview, WebviewUrl, WebviewWindowBuilder};

#[cfg(test)]
pub(crate) mod tests;

/// Every entry webview's label starts with this; each opening adds a fresh UUID.
pub(crate) const LABEL_PREFIX: &str = "secret-entry-";
const DOCUMENT: &str = "/secret-entry.html";
/// Blocking custody workers running at once, stuck ones included.
const WORKERS: usize = 4;
/// Credential requests running at once, retired ones included until they end.
const REQUESTS: usize = 4;
/// How long a caller waits for a worker; the worker itself keeps running.
const DEADLINE: Duration = Duration::from_secs(30);
/// How long a new form's document waits for its webview to be verified private.
const READY_WAIT: Duration = Duration::from_secs(10);
/// How long Clear, Reset and sign-out wait for running credential work to finish.
const DRAIN: Duration = Duration::from_secs(2);

/// The entry document's response policy; its page carries the same one in a
/// meta tag, so the stricter of either and the app's own always applies.
pub(crate) const ENTRY_POLICY: &str = "default-src 'none'; script-src 'self'; style-src 'self'; \
    font-src 'self'; img-src 'none'; connect-src ipc: http://ipc.localhost; object-src 'none'; \
    frame-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const UNAVAILABLE: &str = "Saved plugin credentials are unavailable";
pub(crate) const BUSY: &str = "Saved plugin credentials are in use; try again in a moment";
const GONE: &str = "This form is no longer open";
const STOPPED: &str = "Buzz is closing or signing out";
const RELOADED: &str = "Buzz reloaded; try again";
const FORM_OPEN: &str = "Another credential form is open";
/// The form was retired, or changed, before its answer: a save may or may not
/// have happened.
const CHANGED: &str =
    "Plugins or Buzz changed while the credential form was open; check its status";
const NO_IDENTITY: &str = "Set up your identity first";
const GONE_IDENTITY: &str = "Your identity changed; reopen Settings";
const LATE: &str = "Buzz couldn't confirm the result in time; check the credential's status";
const FAILED: &str = "Credential work stopped unexpectedly; check the credential's status";
const UNREADABLE: &str = "The saved credential can't be read; reset saved plugin credentials first";
const RESET_UNFINISHED: &str =
    "Reset may not have finished; check the status of saved plugin credentials";
const VALUE: &str = "A credential must be 1–512 visible ASCII characters, with no spaces";
const UNUSABLE: &str = "This plugin can't use that credential now; nothing was sent";
const MISSING: &str = "No credential is saved for this request; nothing was sent";
const UNREADABLE_REQUEST: &str =
    "The saved credential can't be read; check its status in Settings. Nothing was sent";
pub(crate) const RETIRED: &str = "Plugins or Buzz changed while the request ran";
/// Timed out before it was handed to the network.
pub(crate) const LATE_REQUEST: &str = "Host request timed out; nothing was sent";
/// The main window's event asking it to read a slot's status again.
pub(crate) const INVALIDATED: &str = "plugin-credential-status-invalidated";

/// Why native entry can't run in this build, if it can't.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Mode {
    /// A packaged build serving the built entry document.
    Packaged,
    /// `tauri dev`: pages come from the Vite server, outside the entry policy.
    DevServer,
    /// An automation bridge can evaluate script in Buzz's webviews.
    Automated,
}

/// What the entry document shows: all of it derived natively.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Context {
    token: String,
    /// The plugin's id, as its registry entry names it.
    id: String,
    plugin: String,
    slot: SecretSlot,
    replace: bool,
}

/// A form already open for exactly this target, or the one just reserved.
pub(crate) enum Opened {
    Existing(String),
    New(Arc<Session>),
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Phase {
    /// Reserved; its webview isn't verified yet.
    Opening,
    Editing,
    Submitting,
    /// The vault file was renamed into place.
    Committed,
    Retired,
}

/// One opening of the entry form.
pub(crate) struct Session {
    label: String,
    token: String,
    viewer: String,
    page: u64,
    target: CredentialTarget,
    seen: Fingerprint,
    replace: bool,
    /// The publication gate: held only around the vault file's rename.
    phase: Mutex<Gate>,
    loaded: AtomicBool,
    close: Mutex<Option<Box<dyn FnOnce() + Send>>>,
    /// Its view was closed; a committed save may still be finishing.
    viewless: AtomicBool,
}

/// A form's phase and the one answer its opener is owed, taken at most once
/// under this gate.
struct Gate {
    phase: Phase,
    done: Option<Completion>,
}

/// What a form ends with when it doesn't fail.
#[derive(Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub(crate) enum EntryOutcome {
    Saved,
    Cancelled,
}
pub(crate) type Completion = tokio::sync::oneshot::Sender<Result<EntryOutcome, String>>;

fn answer(done: Option<Completion>, result: Result<EntryOutcome, String>) {
    if let Some(done) = done {
        let _ = done.send(result);
    }
}

/// Asks the main view to read one slot's status again. It says nothing about
/// what changed: no value, outcome or error.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub(crate) struct Invalidated {
    pub(crate) viewer: String,
    pub(crate) id: String,
    pub(crate) revision: String,
    pub(crate) slot: String,
}
type Notify = Arc<dyn Fn(Invalidated) + Send + Sync>;

/// The native call that admitted a form owns it until the call settles;
/// dropped before then, it retires that form and no other.
struct Abandon<'a>(&'a HostSecrets, Option<&'a Arc<Session>>);
impl Abandon<'_> {
    fn settle(mut self) {
        self.1 = None;
    }
}
impl Drop for Abandon<'_> {
    fn drop(&mut self) {
        if let Some(session) = self.1 {
            self.0.fail(session, GONE);
        }
    }
}

impl Session {
    pub(crate) fn label(&self) -> &str {
        &self.label
    }
    fn phase(&self) -> MutexGuard<'_, Gate> {
        self.phase.lock().unwrap_or_else(|e| e.into_inner())
    }
    fn is(&self, id: &str, revision: &str, slot: &str, viewer: &str, page: u64) -> bool {
        self.target.id == id
            && self.target.revision == revision
            && self.target.slot.id == slot
            && self.viewer == viewer
            && self.page == page
    }
    /// Retire unless already committed, refuse its answer, then close its view.
    fn retire(&self, error: &str) {
        let done = {
            let mut gate = self.phase();
            if gate.phase != Phase::Committed {
                gate.phase = Phase::Retired;
            }
            gate.done.take()
        };
        self.close_view();
        answer(done, Err(error.into()));
    }
    fn invalidated(&self) -> Invalidated {
        Invalidated {
            viewer: self.viewer.clone(),
            id: self.target.id.clone(),
            revision: self.target.revision.clone(),
            slot: self.target.slot.id.clone(),
        }
    }
    fn close_view(&self) {
        self.viewless.store(true, Ordering::SeqCst);
        let close = self.close.lock().unwrap_or_else(|e| e.into_inner()).take();
        if let Some(close) = close {
            close();
        }
    }
}

struct State {
    stopped: bool,
    paused: usize,
    /// Main document generation; a new document invalidates every session.
    page: u64,
    /// A form being opened, before it has a session.
    opening: Option<Arc<Reservation>>,
    current: Option<Arc<Session>>,
    /// Credential requests still running, retired ones until they end.
    requests: Vec<Arc<Ticket>>,
}

/// One credential request, from admission until its work really returns.
/// Its flags change only under the state lock.
struct Ticket {
    plugin: String,
    viewer: String,
    page: u64,
    /// Once set it stays set, so a later look or subscriber still sees it.
    retired: watch::Sender<bool>,
    issued: AtomicBool,
}
impl Ticket {
    fn retire(&self) {
        // Kept even with no receiver, unlike `send`.
        self.retired.send_replace(true);
    }
    fn is_retired(&self) -> bool {
        *self.retired.borrow()
    }
}

/// What a form being opened is for, so retirement can cancel it.
struct Reservation {
    plugin: String,
}
/// Holds a reservation until the form has a session; leaves a newer one alone.
struct Reserved<'a>(&'a HostSecrets, Arc<Reservation>);
impl Drop for Reserved<'_> {
    fn drop(&mut self) {
        let mut state = self.0 .0.state();
        if state
            .opening
            .as_ref()
            .is_some_and(|r| Arc::ptr_eq(r, &self.1))
        {
            state.opening = None;
        }
    }
}

struct Owner {
    custody: Result<(Arc<Vault>, String), String>,
    mode: Mode,
    deadline: Duration,
    state: Mutex<State>,
    workers: Mutex<usize>,
    notify: OnceLock<Notify>,
    /// Runs on a save's worker right after its rename, so tests can hold it there.
    #[cfg(test)]
    after_commit: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
}

/// Holds a custody worker's place until the worker itself returns.
struct Permit(Arc<Owner>);
impl Drop for Permit {
    fn drop(&mut self) {
        *self.0.workers.lock().unwrap_or_else(|e| e.into_inner()) -= 1;
    }
}

/// Refuses new credential work until dropped; for a sign-out attempt.
pub(crate) struct Paused(Arc<Owner>);
impl Drop for Paused {
    fn drop(&mut self) {
        self.0.state().paused -= 1;
    }
}

#[derive(Clone)]
pub(crate) struct HostSecrets(Arc<Owner>);

impl HostSecrets {
    /// `custody` is this process's one vault, opened from the native root, and
    /// the plugin profile's namespace in it.
    pub(crate) fn new(custody: Result<(Arc<Vault>, String), String>, mode: Mode) -> Self {
        Self::with_deadline(custody, mode, DEADLINE)
    }
    fn with_deadline(
        custody: Result<(Arc<Vault>, String), String>,
        mode: Mode,
        deadline: Duration,
    ) -> Self {
        Self(Arc::new(Owner {
            custody,
            mode,
            deadline,
            state: Mutex::new(State {
                stopped: false,
                paused: 0,
                page: 0,
                opening: None,
                current: None,
                requests: Vec::new(),
            }),
            workers: Mutex::new(0),
            notify: OnceLock::new(),
            #[cfg(test)]
            after_commit: Mutex::new(None),
        }))
    }
    /// Where status invalidations go: the main window, once the app exists.
    pub(crate) fn on_invalidate(&self, notify: impl Fn(Invalidated) + Send + Sync + 'static) {
        let _ = self.0.notify.set(Arc::new(notify));
    }
    /// Opens this process's vault: no key is read until a credential is used.
    pub(crate) fn custody(
        manager: &Result<Manager, String>,
    ) -> Result<(Arc<Vault>, String), String> {
        let manager = manager.as_ref().map_err(|_| UNAVAILABLE.to_owned())?;
        let (root, namespace) = manager.credential_context().map_err(String::from)?;
        let keys = Arc::new(secret_vault::OsKeys(root.build()));
        let vault = Vault::open(root, keys).map_err(String::from)?;
        Ok((Arc::new(vault), namespace))
    }

    /// Management is about to change `what`: retire its form and requests at once.
    pub(crate) fn retire(&self, what: Retire<'_>) {
        let session = {
            let mut state = self.0.state();
            for ticket in &state.requests {
                if !matches!(what, Retire::Plugin(id) if ticket.plugin != id) {
                    ticket.retire();
                }
            }
            if state
                .opening
                .as_ref()
                .is_some_and(|r| !matches!(what, Retire::Plugin(id) if r.plugin != id))
            {
                state.opening = None;
            }
            match (&state.current, what) {
                (Some(session), Retire::Plugin(id)) if session.target.id != id => None,
                (Some(_), _) => state.current.take(),
                (None, _) => None,
            }
        };
        if let Some(session) = session {
            session.retire(CHANGED);
            self.0.invalidate(&session);
        }
    }
    /// A new main document: nothing the old one started may finish.
    pub(crate) fn page_load(&self) {
        {
            let mut state = self.0.state();
            state.page = state.page.wrapping_add(1);
        }
        self.retire(Retire::All);
    }
    /// Buzz is quitting or its main window closed for good.
    pub(crate) fn stop(&self) {
        self.0.state().stopped = true;
        self.retire(Retire::All);
    }
    /// Retire every form and refuse new work until the guard drops, then wait
    /// briefly for running work. Work still running keeps what it holds.
    pub(crate) async fn pause(&self) -> Paused {
        self.0.state().paused += 1;
        let paused = Paused(self.0.clone());
        self.retire(Retire::All);
        self.drain().await;
        paused
    }
    /// Wait briefly for every running worker and request to end.
    async fn drain(&self) {
        self.wait_until(|| self.running() == 0 && self.0.state().requests.is_empty())
            .await;
    }
    /// Whether a retired request for `plugin` hasn't ended yet.
    fn retiring(&self, plugin: &str) -> bool {
        self.0
            .state()
            .requests
            .iter()
            .any(|ticket| ticket.plugin == plugin && ticket.is_retired())
    }
    async fn wait_until(&self, done: impl Fn() -> bool) {
        let until = tokio::time::Instant::now() + DRAIN;
        while !done() && tokio::time::Instant::now() < until {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
    #[cfg(test)]
    fn after_commit(&self) {
        let hook = self.0.after_commit.lock().unwrap().clone();
        if let Some(hook) = hook {
            hook();
        }
    }
    fn running(&self) -> usize {
        *self.0.workers.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The slot's saved state for the current identity; with `expected`,
    /// only while that is the current identity, so a view never shows
    /// another identity's state.
    pub(crate) async fn status(
        &self,
        manager: Manager,
        identity: &IdentityHost,
        id: String,
        revision: String,
        slot: String,
        expected: Option<String>,
    ) -> Result<SlotState, String> {
        let (viewer, page) = self.admit(identity)?;
        if expected.is_some_and(|expected| expected != viewer) {
            return Err(GONE_IDENTITY.into());
        }
        let (vault, namespace) = self.vault()?;
        let state = {
            let viewer = viewer.clone();
            self.run(move || {
                let target = manager.credential_target(&id, &revision, &slot, &viewer)?;
                let (state, _) = vault
                    .status(&viewer, &namespace, &target.id, &target.slot)
                    .map_err(String::from)?;
                // Management may have changed the plugin while the vault was read.
                manager.credential_current(&target, &viewer)?;
                Ok::<_, String>(state)
            })
            .await??
        };
        self.current_for(page, &viewer, identity)?;
        Ok(state)
    }

    /// Reserve the form for this target, or name the one already open for it.
    /// A new form owes `done` its one answer; an existing one never takes it.
    pub(crate) async fn open(
        &self,
        manager: Manager,
        identity: &IdentityHost,
        id: String,
        revision: String,
        slot: String,
        done: Option<Completion>,
    ) -> Result<Opened, String> {
        match self.0.mode {
            Mode::Packaged => {}
            Mode::DevServer => return Err("Credential entry needs a packaged build of Buzz".into()),
            Mode::Automated => {
                return Err("Credential entry is unavailable while automation is attached".into())
            }
        }
        let (viewer, page) = self.admit(identity)?;
        let reserved = match self.reserve(&id, &revision, &slot, &viewer, page)? {
            Ok(reserved) => reserved,
            Err(opened) => return Ok(opened),
        };
        let (vault, namespace) = self.vault()?;
        let found = {
            let viewer = viewer.clone();
            let (id, revision, slot) = (id.clone(), revision.clone(), slot.clone());
            self.run(move || {
                let target = manager.credential_target(&id, &revision, &slot, &viewer)?;
                let (state, seen) = vault
                    .status(&viewer, &namespace, &target.id, &target.slot)
                    .map_err(String::from)?;
                manager.credential_current(&target, &viewer)?;
                Ok::<_, String>((target, state, seen))
            })
            .await??
        };
        let (target, state, seen) = found;
        if state == SlotState::Unreadable {
            return Err(UNREADABLE.into());
        }
        self.owns_viewer(&viewer, identity)?;
        let mut current = self.0.state();
        if current.stopped || current.paused > 0 {
            return Err(STOPPED.into());
        }
        if current.page != page {
            return Err(RELOADED.into());
        }
        // Retired while its status was read: Close, a new document or management.
        if !current
            .opening
            .as_ref()
            .is_some_and(|r| Arc::ptr_eq(r, &reserved.1))
        {
            return Err(GONE.into());
        }
        current.opening = None;
        let session = Arc::new(Session {
            label: format!("{LABEL_PREFIX}{}", uuid::Uuid::new_v4()),
            token: token()?,
            viewer,
            page,
            target,
            seen,
            replace: state == SlotState::Saved,
            phase: Mutex::new(Gate {
                phase: Phase::Opening,
                done,
            }),
            loaded: AtomicBool::new(false),
            close: Mutex::new(None),
            viewless: AtomicBool::new(false),
        });
        current.current = Some(session.clone());
        Ok(Opened::New(session))
    }
    /// Reserve the one form before any wait, so retirement can cancel it;
    /// or name the form already open for exactly this target.
    fn reserve(
        &self,
        id: &str,
        revision: &str,
        slot: &str,
        viewer: &str,
        page: u64,
    ) -> Result<Result<Reserved<'_>, Opened>, String> {
        let mut state = self.0.state();
        match &state.current {
            // A closed view still finishing its save has nothing to show.
            Some(session)
                if session.is(id, revision, slot, viewer, page)
                    && !session.viewless.load(Ordering::SeqCst) =>
            {
                return Ok(Err(Opened::Existing(session.label.clone())));
            }
            Some(_) => return Err(FORM_OPEN.into()),
            None => {}
        }
        if state.opening.is_some() {
            return Err(FORM_OPEN.into());
        }
        let reservation = Arc::new(Reservation {
            plugin: id.to_owned(),
        });
        state.opening = Some(reservation.clone());
        Ok(Ok(Reserved(self, reservation)))
    }
    /// How to close `session`'s view; runs at once if it's already retired.
    pub(crate) fn on_close(&self, session: &Session, close: impl FnOnce() + Send + 'static) {
        *session.close.lock().unwrap_or_else(|e| e.into_inner()) = Some(Box::new(close));
        if matches!(session.phase().phase, Phase::Retired | Phase::Committed) {
            session.close_view();
        }
    }
    /// The form's webview was verified private, or couldn't be.
    pub(crate) fn ready(&self, session: &Arc<Session>, private: bool) -> Result<(), String> {
        if private {
            let mut gate = session.phase();
            if gate.phase == Phase::Opening && self.is_current(session) {
                gate.phase = Phase::Editing;
                return Ok(());
            }
            drop(gate);
            self.fail(session, GONE);
            return Err(GONE.into());
        }
        const PUBLIC: &str = "This device's web view can't open a private credential form";
        self.fail(session, PUBLIC);
        Err(PUBLIC.into())
    }
    /// Forget `session` if it's still the current one, retire it and refuse
    /// its answer with `error`.
    pub(crate) fn fail(&self, session: &Arc<Session>, error: &str) {
        self.forget(session);
        session.retire(error);
        self.0.invalidate(session);
    }
    fn forget(&self, session: &Arc<Session>) {
        let mut state = self.0.state();
        if state
            .current
            .as_ref()
            .is_some_and(|c| Arc::ptr_eq(c, session))
        {
            state.current = None;
        }
    }
    /// The user closed the form. Before its save is committed that cancels
    /// it, if it is still the current form; after, only its view goes, and it
    /// stays current until the save really ends, so management can still
    /// refuse it.
    fn close_by_user(&self, session: &Arc<Session>, identity: &IdentityHost) {
        let settled = {
            let mut gate = session.phase();
            let mut state = self.0.state();
            let current = state
                .current
                .as_ref()
                .is_some_and(|c| Arc::ptr_eq(c, session));
            // Retirement or failure that already took it owes its own answer.
            if gate.phase == Phase::Committed || !current {
                None
            } else {
                let cancelled = !state.stopped
                    && state.paused == 0
                    && state.page == session.page
                    && self.owns(session, identity).is_ok();
                state.current = None;
                gate.phase = Phase::Retired;
                let result = if cancelled {
                    Ok(EntryOutcome::Cancelled)
                } else {
                    Err(CHANGED.into())
                };
                Some((gate.done.take(), result))
            }
        };
        session.close_view();
        if let Some((done, result)) = settled {
            answer(done, result);
            self.0.invalidate(session);
        }
    }

    /// The entry webview started loading a document: only its first may run.
    pub(crate) fn entry_load(&self, label: &str) {
        if let Some(session) = self.by_label(label) {
            if session.loaded.swap(true, Ordering::SeqCst) {
                self.fail(&session, GONE);
            }
        }
    }
    /// The entry webview is closing or gone.
    pub(crate) fn entry_closed(&self, identity: &IdentityHost, label: &str) {
        if let Some(session) = self.by_label(label) {
            self.close_by_user(&session, identity);
        }
    }

    /// Show a new form, then wait for the answer it owes. If this future is
    /// dropped first, even while the form is still being shown, only that
    /// form is retired.
    pub(crate) async fn answer(
        &self,
        session: &Arc<Session>,
        shown: impl Future<Output = Result<(), String>>,
        done: tokio::sync::oneshot::Receiver<Result<EntryOutcome, String>>,
    ) -> Result<EntryOutcome, String> {
        let abandon = Abandon(self, Some(session));
        let result = match shown.await {
            Ok(()) => done.await.unwrap_or_else(|_| Err(FAILED.into())),
            Err(error) => Err(error),
        };
        abandon.settle();
        result
    }

    /// The form's context, once its webview is verified.
    pub(crate) async fn context(
        &self,
        identity: &IdentityHost,
        label: &str,
        document: bool,
    ) -> Result<Context, String> {
        let session = self.caller(label, document)?;
        let until = tokio::time::Instant::now() + READY_WAIT;
        loop {
            match session.phase().phase {
                Phase::Editing => break,
                Phase::Opening if tokio::time::Instant::now() < until => {}
                _ => return Err(GONE.into()),
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        self.owns(&session, identity)?;
        Ok(Context {
            token: session.token.clone(),
            id: session.target.id.clone(),
            plugin: session.target.name.clone(),
            slot: session.target.slot.clone(),
            replace: session.replace,
        })
    }

    /// Save the form's value. Success means the vault file was replaced.
    pub(crate) async fn submit(
        &self,
        manager: Manager,
        identity: &IdentityHost,
        label: &str,
        document: bool,
        token: &str,
        value: Zeroizing<String>,
    ) -> Result<(), String> {
        let session = self.caller(label, document)?;
        if session.token != token {
            return Err(GONE.into());
        }
        if !secret_vault::valid_value(value.as_bytes()) {
            return Err(VALUE.into());
        }
        let (vault, namespace) = self.vault()?;
        let permit = self.permit()?;
        {
            let mut gate = session.phase();
            if gate.phase != Phase::Editing {
                return Err(GONE.into());
            }
            self.owns(&session, identity)?;
            gate.phase = Phase::Submitting;
        }
        let (owner, worker, worker_identity) = (self.clone(), session.clone(), identity.clone());
        let saved = self
            .spawn(permit, move || {
                let mut changed = None;
                let saved = vault.save_checked(
                    &worker.viewer,
                    &namespace,
                    &worker.target.id,
                    &worker.target.slot,
                    value.as_bytes(),
                    Some(&worker.seen),
                    &mut |publish| {
                        // After any OS prompt, with the vault's locks still held.
                        if let Err(error) =
                            manager.credential_current(&worker.target, &worker.viewer)
                        {
                            changed = Some(error);
                            return Err(secret_vault::Error::Closed);
                        }
                        owner.commit(&worker, &worker_identity, publish)
                    },
                );
                drop(value);
                #[cfg(test)]
                if saved.is_ok() {
                    owner.after_commit();
                }
                // Publication has really settled, even if the form's answer
                // went out long ago: whoever shows its status reads it again.
                owner.0.invalidate(&worker);
                saved
                    .map_err(|error| Failure {
                        // Nothing was written, and the form is still current.
                        retry: changed.is_none()
                            && matches!(
                                error,
                                secret_vault::Error::Busy | secret_vault::Error::Store(_)
                            ),
                        message: changed.unwrap_or_else(|| error.to_string()),
                    })
                    // Management may have changed the plugin since the rename.
                    .map(|()| {
                        manager
                            .credential_current(&worker.target, &worker.viewer)
                            .is_ok()
                    })
            })
            .await;
        match saved {
            Ok(Ok(true)) => self.succeed(&session, identity),
            Ok(Ok(false)) => {
                self.fail(&session, CHANGED);
                Err(CHANGED.into())
            }
            Ok(Err(Failure { message, retry })) => {
                let mut gate = session.phase();
                if retry && gate.phase == Phase::Submitting {
                    gate.phase = Phase::Editing;
                } else {
                    drop(gate);
                    self.fail(&session, &message);
                }
                Err(message)
            }
            Err(error) => {
                self.fail(&session, &error);
                Err(error)
            }
        }
    }
    /// The save really ended. Under the gates, either it is still the current
    /// form and its answer is saved, or something changed and it is refused;
    /// either way it stops being current at once.
    fn succeed(&self, session: &Arc<Session>, identity: &IdentityHost) -> Result<(), String> {
        let (done, saved) = {
            let mut gate = session.phase();
            if gate.phase != Phase::Committed {
                return Err(GONE.into());
            }
            let mut state = self.0.state();
            let current = state
                .current
                .as_ref()
                .is_some_and(|c| Arc::ptr_eq(c, session));
            let saved = current
                && !state.stopped
                && state.paused == 0
                && state.page == session.page
                && self.owns(session, identity).is_ok();
            if current {
                state.current = None;
            }
            (gate.done.take(), saved)
        };
        session.close_view();
        self.0.invalidate(session);
        if saved {
            answer(done, Ok(EntryOutcome::Saved));
            Ok(())
        } else {
            answer(done, Err(CHANGED.into()));
            Err(CHANGED.into())
        }
    }
    /// Publish under the session's gate, only while it is still the current
    /// form of the current page and identity.
    fn commit(
        &self,
        session: &Arc<Session>,
        identity: &IdentityHost,
        publish: &mut dyn FnMut() -> secret_vault::Result<()>,
    ) -> secret_vault::Result<()> {
        let mut gate = session.phase();
        if gate.phase != Phase::Submitting
            || !self.is_current(session)
            || self.owns(session, identity).is_err()
        {
            return Err(secret_vault::Error::Closed);
        }
        publish()?;
        gate.phase = Phase::Committed;
        Ok(())
    }

    /// Close the form without saving; a save already renamed stays saved.
    /// A form whose context never loaded has no token, yet its own webview
    /// on its own document may still close it: that only ends this form.
    pub(crate) fn cancel(
        &self,
        identity: &IdentityHost,
        label: &str,
        document: bool,
        token: Option<&str>,
    ) -> Result<(), String> {
        let session = self.caller(label, document)?;
        if token.is_some_and(|token| token != session.token) {
            return Err(GONE.into());
        }
        self.close_by_user(&session, identity);
        Ok(())
    }

    /// Remove the slot's saved credential.
    pub(crate) async fn clear(
        &self,
        manager: Manager,
        identity: &IdentityHost,
        id: String,
        revision: String,
        slot: String,
    ) -> Result<(), String> {
        let (viewer, page) = self.admit(identity)?;
        self.retire(Retire::Plugin(&id));
        // Waits only for the requests just retired. An unrelated one keeps
        // running, and while it holds its credential this Clear is Busy.
        self.wait_until(|| !self.retiring(&id)).await;
        let (vault, namespace) = self.vault()?;
        let (owner, identity) = (self.clone(), identity.clone());
        self.run(move || {
            let target = manager.credential_target(&id, &revision, &slot, &viewer)?;
            let mut changed = None;
            vault
                .clear_checked(
                    &viewer,
                    &namespace,
                    &target.id,
                    &target.slot.id,
                    &mut |publish| {
                        if let Err(error) = manager.credential_current(&target, &viewer) {
                            changed = Some(error);
                            return Err(secret_vault::Error::Closed);
                        }
                        // The state lock orders this against a new main document.
                        let _state = match owner.current_locked(page, &viewer, &identity) {
                            Ok(state) => state,
                            Err(error) => {
                                changed = Some(error);
                                return Err(secret_vault::Error::Closed);
                            }
                        };
                        publish()
                    },
                )
                .map_err(|error| changed.unwrap_or_else(|| error.to_string()))
        })
        .await?
    }

    /// Delete this identity's saved plugin credentials in this build, across
    /// its profiles. Other identities' are untouched.
    pub(crate) async fn reset(&self, identity: &IdentityHost) -> Result<(), String> {
        let (viewer, page) = self.admit(identity)?;
        let (vault, _) = self.vault()?;
        self.retire(Retire::All);
        self.drain().await;
        let (owner, identity) = (self.clone(), identity.clone());
        self.run(move || {
            let mut refused = None;
            let mut begun = false;
            // Checked with every lock held, right before the key is deleted;
            // nothing is held across the deletion itself.
            let reset = vault.reset_checked(&viewer, &mut || {
                if let Err(error) = owner.current_locked(page, &viewer, &identity) {
                    refused = Some(error);
                    return Err(secret_vault::Error::Closed);
                }
                begun = true;
                Ok(())
            });
            match (reset, refused) {
                (Ok(()), _) => Ok(()),
                (Err(_), Some(refused)) => Err(refused),
                (Err(_), None) if begun => Err(RESET_UNFINISHED.into()),
                (Err(error), None) => Err(error.to_string()),
            }
        })
        .await?
    }

    /// Admit a credential request for `plugin`: a ticket that retirement can
    /// reach, taken before anything waits.
    pub(crate) fn admit_request(
        &self,
        identity: &IdentityHost,
        plugin: &str,
    ) -> Result<(Live, Waiter), String> {
        let (viewer, page) = self.admit(identity)?;
        self.register(viewer, page, plugin)
    }
    /// Registers a request admitted on `page`, which retirement since then
    /// refuses: the ticket must never adopt a newer page.
    fn register(&self, viewer: String, page: u64, plugin: &str) -> Result<(Live, Waiter), String> {
        let (vault, namespace) = self.vault()?;
        let mut state = self.0.state();
        if state.stopped || state.paused > 0 {
            return Err(STOPPED.into());
        }
        if state.page != page {
            return Err(RETIRED.into());
        }
        if state.requests.len() >= REQUESTS {
            return Err(BUSY.into());
        }
        let ticket = Arc::new(Ticket {
            plugin: plugin.to_owned(),
            viewer,
            page,
            retired: watch::Sender::new(false),
            issued: AtomicBool::new(false),
        });
        state.requests.push(ticket.clone());
        drop(state);
        let live = Live {
            owner: self.clone(),
            ticket: ticket.clone(),
            vault,
            namespace,
        };
        Ok((live, Waiter(self.clone(), ticket)))
    }

    fn admit(&self, identity: &IdentityHost) -> Result<(String, u64), String> {
        let page = {
            let state = self.0.state();
            if state.stopped || state.paused > 0 {
                return Err(STOPPED.into());
            }
            state.page
        };
        Ok((self.viewer(identity)?, page))
    }
    fn viewer(&self, identity: &IdentityHost) -> Result<String, String> {
        self.peek(identity)?.ok_or_else(|| NO_IDENTITY.into())
    }
    /// Admission is open, `page` is the main document and `viewer` the
    /// identity; holding the result orders work against retirement.
    fn current_locked(
        &self,
        page: u64,
        viewer: &str,
        identity: &IdentityHost,
    ) -> Result<MutexGuard<'_, State>, String> {
        let state = self.0.state();
        if state.stopped || state.paused > 0 {
            return Err(STOPPED.into());
        }
        if state.page != page {
            return Err(RELOADED.into());
        }
        self.owns_viewer(viewer, identity)?;
        Ok(state)
    }
    fn current_for(&self, page: u64, viewer: &str, identity: &IdentityHost) -> Result<(), String> {
        self.current_locked(page, viewer, identity).map(drop)
    }
    /// The session is current for this page and admission is open.
    fn is_current(&self, session: &Arc<Session>) -> bool {
        let state = self.0.state();
        !state.stopped
            && state.paused == 0
            && state.page == session.page
            && state
                .current
                .as_ref()
                .is_some_and(|c| Arc::ptr_eq(c, session))
    }
    /// The identity that opened the form is still the current one.
    fn peek(&self, identity: &IdentityHost) -> Result<Option<String>, String> {
        identity.current_viewer()
    }
    fn owns(&self, session: &Session, identity: &IdentityHost) -> Result<(), String> {
        self.owns_viewer(&session.viewer, identity)
    }
    fn owns_viewer(&self, viewer: &str, identity: &IdentityHost) -> Result<(), String> {
        match self.peek(identity) {
            Ok(Some(current)) if current == viewer => Ok(()),
            _ => Err(GONE.into()),
        }
    }
    fn by_label(&self, label: &str) -> Option<Arc<Session>> {
        self.0
            .state()
            .current
            .as_ref()
            .filter(|session| session.label == label)
            .cloned()
    }
    /// The current session, if the caller is its own webview on its document.
    fn caller(&self, label: &str, document: bool) -> Result<Arc<Session>, String> {
        let session = self.by_label(label).filter(|_| document).ok_or(GONE)?;
        if self.is_current(&session) {
            Ok(session)
        } else {
            Err(GONE.into())
        }
    }
    fn vault(&self) -> Result<(Arc<Vault>, String), String> {
        self.0
            .custody
            .as_ref()
            .map(|(vault, namespace)| (vault.clone(), namespace.clone()))
            .map_err(Clone::clone)
    }
    fn permit(&self) -> Result<Permit, String> {
        let mut workers = self.0.workers.lock().unwrap_or_else(|e| e.into_inner());
        if *workers >= WORKERS {
            return Err(BUSY.into());
        }
        *workers += 1;
        Ok(Permit(self.0.clone()))
    }
    async fn run<T: Send + 'static>(
        &self,
        work: impl FnOnce() -> T + Send + 'static,
    ) -> Result<T, String> {
        let permit = self.permit()?;
        self.spawn(permit, work).await
    }
    /// Run `work` on a blocking thread that owns `permit`. Past the deadline
    /// the caller gets a fixed answer; the worker keeps everything it holds.
    async fn spawn<T: Send + 'static>(
        &self,
        permit: Permit,
        work: impl FnOnce() -> T + Send + 'static,
    ) -> Result<T, String> {
        let task = tauri::async_runtime::spawn_blocking(move || {
            let _permit = permit;
            work()
        });
        match tokio::time::timeout(self.0.deadline, task).await {
            Ok(Ok(result)) => Ok(result),
            Ok(Err(_)) => Err(FAILED.into()),
            Err(_) => Err(LATE.into()),
        }
    }
}
/// A running credential request's ticket and vault. Whoever holds it is the
/// request's work; dropping it ends the request.
pub(crate) struct Live {
    owner: HostSecrets,
    ticket: Arc<Ticket>,
    vault: Arc<Vault>,
    namespace: String,
}
/// A saved credential with the read locks it holds while in use, and the
/// release it was read for.
pub(crate) struct Credential {
    pub(crate) target: CredentialTarget,
    pub(crate) lease: Retained,
}
impl Live {
    pub(crate) fn viewer(&self) -> &str {
        &self.ticket.viewer
    }
    /// Run `work` on a blocking thread that takes a worker's place and this
    /// request along, giving the request back once it returns; a caller that
    /// stops waiting leaves both running. With every place taken, it is
    /// refused as [`BUSY`] and nothing runs.
    pub(crate) async fn on_worker<T: Send + 'static>(
        self,
        work: impl FnOnce() -> T + Send + 'static,
    ) -> Result<(Live, T), String> {
        let permit = self.owner.permit()?;
        tauri::async_runtime::spawn_blocking(move || {
            let _permit = permit;
            let result = work();
            (self, result)
        })
        .await
        .map_err(|_| FAILED.to_owned())
    }
    /// Run the request's one blocking step after its response arrives, taking
    /// the request along and giving it back once it returns. It takes no
    /// custody worker's place: each request has at most one, so admission's
    /// [`REQUESTS`] bounds them, and a response never waits on key-store work.
    pub(crate) async fn complete<T: Send + 'static>(
        self,
        work: impl FnOnce() -> T + Send + 'static,
    ) -> Result<(Live, T), String> {
        tauri::async_runtime::spawn_blocking(move || {
            let result = work();
            (self, result)
        })
        .await
        .map_err(|_| FAILED.to_owned())
    }
    /// Resolves once anything retires this request, including before this
    /// was called.
    pub(crate) fn retired(&self) -> impl Future<Output = ()> + Send + 'static {
        let mut retired = self.ticket.retired.subscribe();
        async move {
            let _ = retired.wait_for(|retired| *retired).await;
        }
    }
    /// Read `slot` of plugin `id` at `revision` for this request's identity,
    /// checking `allowed` against the declared slot before any key is read,
    /// and checking that the release still stands after.
    pub(crate) async fn read(
        self,
        manager: Manager,
        id: String,
        revision: String,
        slot: String,
        allowed: impl FnOnce(&SecretSlot) -> Result<(), String> + Send + 'static,
    ) -> Result<(Live, Result<Credential, String>), String> {
        let (vault, namespace, viewer) = (
            self.vault.clone(),
            self.namespace.clone(),
            self.ticket.viewer.clone(),
        );
        self.on_worker(move || {
            let target = manager
                .credential_target(&id, &revision, &slot, &viewer)
                .map_err(|_| UNUSABLE.to_owned())?;
            allowed(&target.slot)?;
            let lease = vault
                .read_retained(&viewer, &namespace, &target.id, &target.slot)
                .map_err(read_error)?;
            manager
                .credential_current(&target, &viewer)
                .map_err(|_| UNUSABLE.to_owned())?;
            Ok(Credential { target, lease })
        })
        .await
    }
    /// The request's handoff: `send` runs under the state gate, only while
    /// this request is unretired, its page and identity current and its
    /// deadline not past. Retirement first means nothing is sent.
    pub(crate) fn issue<T>(
        &self,
        identity: &IdentityHost,
        deadline: tokio::time::Instant,
        send: impl FnOnce() -> Result<T, String>,
    ) -> Result<T, String> {
        let _state = self.current(identity, deadline)?;
        let sent = send()?;
        self.ticket.issued.store(true, Ordering::SeqCst);
        Ok(sent)
    }
    /// Whether the answer may still be delivered, decided under the gate.
    pub(crate) fn deliver(
        &self,
        identity: &IdentityHost,
        deadline: tokio::time::Instant,
    ) -> Result<(), String> {
        self.current(identity, deadline).map(drop)
    }
    fn current(
        &self,
        identity: &IdentityHost,
        deadline: tokio::time::Instant,
    ) -> Result<MutexGuard<'_, State>, String> {
        let state = self.owner.0.state();
        if state.stopped
            || state.paused > 0
            || state.page != self.ticket.page
            || self.ticket.is_retired()
            || self
                .owner
                .owns_viewer(&self.ticket.viewer, identity)
                .is_err()
        {
            return Err(RETIRED.into());
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(LATE_REQUEST.into());
        }
        Ok(state)
    }
}
impl Drop for Live {
    fn drop(&mut self) {
        let mut state = self.owner.0.state();
        state.requests.retain(|t| !Arc::ptr_eq(t, &self.ticket));
    }
}
/// The caller's hold on a request: stopping waiting retires it.
pub(crate) struct Waiter(HostSecrets, Arc<Ticket>);
impl Waiter {
    /// Whether the request was handed to the network.
    pub(crate) fn issued(&self) -> bool {
        self.1.issued.load(Ordering::SeqCst)
    }
    /// Stops waiting: retires the request and says whether it was already
    /// handed to the network. Taken under the issuance gate, so a handoff
    /// either happened before this or never will.
    pub(crate) fn settle(&self) -> bool {
        let _state = self.0 .0.state();
        self.1.retire();
        self.1.issued.load(Ordering::SeqCst)
    }
}
impl Drop for Waiter {
    fn drop(&mut self) {
        let _state = self.0 .0.state();
        self.1.retire();
    }
}
fn read_error(error: secret_vault::Error) -> String {
    match error {
        secret_vault::Error::Missing => MISSING.into(),
        error @ (secret_vault::Error::Busy
        | secret_vault::Error::SigningOut
        | secret_vault::Error::Stale) => error.to_string(),
        _ => UNREADABLE_REQUEST.into(),
    }
}

impl Owner {
    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }
    /// Never under a session's gate or the state lock.
    fn invalidate(&self, session: &Session) {
        if let Some(notify) = self.notify.get() {
            notify(session.invalidated());
        }
    }
}

/// A failed save, and whether the same form may try again.
struct Failure {
    message: String,
    retry: bool,
}

fn token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|_| UNAVAILABLE.to_owned())?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// Whether `url` is the built entry document, exactly.
pub(crate) fn is_document(url: &url::Url) -> bool {
    let local = if cfg!(windows) {
        matches!(url.scheme(), "http" | "https") && url.host_str() == Some("tauri.localhost")
    } else {
        url.scheme() == "tauri" && url.host_str() == Some("localhost")
    };
    local
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url.path() == DOCUMENT
        && url.query().is_none()
        && url.fragment().is_none()
}

pub(crate) fn is_entry(label: &str) -> bool {
    label.starts_with(LABEL_PREFIX)
}

fn require_main<R: Runtime>(webview: &Webview<R>) -> Result<(), String> {
    if webview.label() == "main" {
        Ok(())
    } else {
        Err("Saved plugin credentials are managed from Buzz's main window".into())
    }
}
fn document<R: Runtime>(webview: &Webview<R>) -> bool {
    webview.url().is_ok_and(|url| is_document(&url))
}

#[tauri::command]
#[allow(clippy::too_many_arguments)] // Tauri passes each IPC field as an argument.
pub(crate) async fn plugin_host_secret_status<R: Runtime>(
    webview: Webview<R>,
    secrets: tauri::State<'_, HostSecrets>,
    manager: tauri::State<'_, PluginManager>,
    identity: tauri::State<'_, IdentityHost>,
    id: String,
    revision: String,
    slot: String,
    viewer: Option<String>,
) -> Result<SlotState, String> {
    require_main(&webview)?;
    let manager = manager.0.clone()?;
    secrets
        .status(manager, &identity, id, revision, slot, viewer)
        .await
}

/// Shows the form for the target, then answers once it is saved or
/// cancelled. A form already open for it is only focused, answering null:
/// its own opener keeps its answer.
#[tauri::command]
pub(crate) async fn plugin_host_secret_open_entry<R: Runtime>(
    webview: Webview<R>,
    secrets: tauri::State<'_, HostSecrets>,
    manager: tauri::State<'_, PluginManager>,
    identity: tauri::State<'_, IdentityHost>,
    id: String,
    revision: String,
    slot: String,
) -> Result<Option<EntryOutcome>, String> {
    require_main(&webview)?;
    let manager = manager.0.clone()?;
    let app = webview.app_handle();
    let (done, answer) = tokio::sync::oneshot::channel();
    match secrets
        .open(manager, &identity, id, revision, slot, Some(done))
        .await?
    {
        Opened::Existing(label) => focus(app, &label).map(|()| None),
        Opened::New(session) => secrets
            .answer(&session, show(app, &secrets, &session), answer)
            .await
            .map(Some),
    }
}

/// Shows the form for a plugin, then answers once it is saved or cancelled.
#[tauri::command]
pub(crate) async fn plugin_host_secret_request_entry<R: Runtime>(
    webview: Webview<R>,
    secrets: tauri::State<'_, HostSecrets>,
    manager: tauri::State<'_, PluginManager>,
    identity: tauri::State<'_, IdentityHost>,
    id: String,
    revision: String,
    slot: String,
) -> Result<EntryOutcome, String> {
    require_main(&webview)?;
    let manager = manager.0.clone()?;
    let app = webview.app_handle();
    let (done, answer) = tokio::sync::oneshot::channel();
    match secrets
        .open(manager, &identity, id, revision, slot, Some(done))
        .await?
    {
        // A form already open for it answers whoever opened it, not this caller.
        Opened::Existing(label) => {
            let _ = focus(app, &label);
            Err(FORM_OPEN.into())
        }
        Opened::New(session) => {
            secrets
                .answer(&session, show(app, &secrets, &session), answer)
                .await
        }
    }
}

fn focus<R: Runtime>(app: &tauri::AppHandle<R>, label: &str) -> Result<(), String> {
    let window = app.get_webview_window(label).ok_or(FORM_OPEN)?;
    let _ = window.set_focus();
    Ok(())
}

/// Builds, verifies and shows a new form. One that can't be shown is
/// retired, which refuses its answer.
async fn show<R: Runtime>(
    app: &tauri::AppHandle<R>,
    secrets: &HostSecrets,
    session: &Arc<Session>,
) -> Result<(), String> {
    let window = match build_window(app, session) {
        Ok(window) => window,
        Err(error) => {
            secrets.fail(session, &error);
            return Err(error);
        }
    };
    let closing = window.clone();
    let main = app.get_webview_window("main");
    secrets.on_close(session, move || {
        let _ = closing.destroy();
        if let Some(main) = main.filter(|main| main.is_visible().unwrap_or(false)) {
            let _ = main.set_focus();
        }
    });
    secrets.ready(session, private(&window).await)?;
    if window.show().is_err() {
        secrets.fail(session, GONE);
        return Err(GONE.into());
    }
    let _ = window.set_focus();
    Ok(())
}

fn build_window<R: Runtime>(
    app: &tauri::AppHandle<R>,
    session: &Session,
) -> Result<tauri::WebviewWindow<R>, String> {
    WebviewWindowBuilder::new(
        app,
        session.label(),
        WebviewUrl::App("secret-entry.html".into()),
    )
    .title("Save credential — Buzz")
    .inner_size(440.0, 300.0)
    .resizable(false)
    .center()
    .visible(false)
    .incognito(true)
    // Best effort: where the platform supports it, other apps can't capture
    // the window and the webview doesn't offer stored form data.
    .content_protected(true)
    .general_autofill_enabled(false)
    .devtools(false)
    .disable_drag_drop_handler()
    .on_navigation(is_document)
    .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
    .on_download(|_, _| false)
    .on_web_resource_request(|request, response| entry_response(request.uri().path(), response))
    .build()
    .map_err(|_| "Couldn't open the credential form".to_owned())
}

/// The entry document gets its own restrictive policy in place of the app's.
/// Tauri serves index.html for a missing asset, so a build without the entry
/// document serves nothing rather than the main app under the entry label.
pub(crate) fn entry_response(
    path: &str,
    response: &mut tauri::http::Response<std::borrow::Cow<'static, [u8]>>,
) {
    if path != DOCUMENT {
        return;
    }
    response.headers_mut().insert(
        tauri::http::header::CONTENT_SECURITY_POLICY,
        tauri::http::HeaderValue::from_static(ENTRY_POLICY),
    );
    let marker = br#"name="buzz-document" content="secret-entry""#;
    if !response
        .body()
        .windows(marker.len())
        .any(|window| window == marker)
    {
        *response.status_mut() = tauri::http::StatusCode::NOT_FOUND;
        *response.body_mut() = std::borrow::Cow::Borrowed(&[]);
    }
}

/// Wry honors a private profile on WebView2 101.0.1210.39 and later, and
/// silently ignores it before; check rather than trust the request.
#[cfg(windows)]
async fn private<R: Runtime>(window: &tauri::WebviewWindow<R>) -> bool {
    let (sender, receiver) = tokio::sync::oneshot::channel();
    let probed = window.with_webview(move |webview| {
        use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_13;
        use windows_core::Interface;
        let private = unsafe {
            webview
                .controller()
                .CoreWebView2()
                .and_then(|core| core.cast::<ICoreWebView2_13>())
                .and_then(|core| core.Profile())
                .and_then(|profile| {
                    let mut private = windows_core::BOOL::default();
                    profile.IsInPrivateModeEnabled(&mut private)?;
                    Ok(private.as_bool())
                })
        };
        let _ = sender.send(private.unwrap_or(false));
    });
    probed.is_ok() && receiver.await.unwrap_or(false)
}
/// WKWebView and WebKitGTK give an incognito webview its own
/// non-persistent store.
#[cfg(not(windows))]
async fn private<R: Runtime>(_window: &tauri::WebviewWindow<R>) -> bool {
    true
}

#[tauri::command]
pub(crate) async fn plugin_host_secret_clear<R: Runtime>(
    webview: Webview<R>,
    secrets: tauri::State<'_, HostSecrets>,
    manager: tauri::State<'_, PluginManager>,
    identity: tauri::State<'_, IdentityHost>,
    id: String,
    revision: String,
    slot: String,
) -> Result<(), String> {
    require_main(&webview)?;
    let manager = manager.0.clone()?;
    secrets.clear(manager, &identity, id, revision, slot).await
}

#[tauri::command]
pub(crate) async fn plugin_host_secret_reset<R: Runtime>(
    webview: Webview<R>,
    secrets: tauri::State<'_, HostSecrets>,
    identity: tauri::State<'_, IdentityHost>,
) -> Result<(), String> {
    require_main(&webview)?;
    secrets.reset(&identity).await
}

#[tauri::command]
pub(crate) async fn plugin_host_secret_entry_context<R: Runtime>(
    webview: Webview<R>,
    secrets: tauri::State<'_, HostSecrets>,
    identity: tauri::State<'_, IdentityHost>,
) -> Result<Context, String> {
    secrets
        .context(&identity, webview.label(), document(&webview))
        .await
}

#[tauri::command]
pub(crate) async fn plugin_host_secret_submit<R: Runtime>(
    webview: Webview<R>,
    secrets: tauri::State<'_, HostSecrets>,
    manager: tauri::State<'_, PluginManager>,
    identity: tauri::State<'_, IdentityHost>,
    token: String,
    value: String,
) -> Result<(), String> {
    let value = Zeroizing::new(value);
    let manager = manager.0.clone()?;
    secrets
        .submit(
            manager,
            &identity,
            webview.label(),
            document(&webview),
            &token,
            value,
        )
        .await
}

#[tauri::command]
pub(crate) fn plugin_host_secret_cancel<R: Runtime>(
    webview: Webview<R>,
    secrets: tauri::State<'_, HostSecrets>,
    identity: tauri::State<'_, IdentityHost>,
    token: Option<String>,
) -> Result<(), String> {
    secrets.cancel(
        &identity,
        webview.label(),
        document(&webview),
        token.as_deref(),
    )
}
