//! Keep a bounded, local record of failed, slow and stalled native relay work.
//! The file contains only fixed classes, timestamps, durations, counts, status
//! codes and the relay's short error codes. The native writer owns all file
//! access.

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, VecDeque};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const FILE_NAME: &str = "relay-failures.jsonl";
const CAPACITY: usize = 400;
const MAX_FILE_BYTES: u64 = 96 * 1024;
const FLUSH_EVERY: Duration = Duration::from_secs(5);
const SLOW: Duration = Duration::from_secs(10);
const STALLED: Duration = Duration::from_secs(30);
const STALL_EVERY: Duration = Duration::from_secs(60);
const MERGE_WINDOW_MS: u64 = 10 * 60 * 1000;
const MERGE_DEPTH: usize = 16;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Kind {
    App,
    WindowSend,
    WindowRead,
    AgentRelay,
    Auth,
    Connection,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Outcome {
    Started,
    Slow,
    Stalled,
    Http,
    RateLimited,
    AuthorizationUnavailable,
    Network,
    Timeout,
    SignedOut,
    Auth,
    Refused,
    Invalid,
    Closed,
    Other,
}

/// What a window request asked the relay for, from its path and the keys of
/// its filters: never their values.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Request {
    Query,
    /// A filter with a `search` term.
    Search,
    /// An incremental artifact sync page or current-rows read.
    ArtifactSync,
    /// Another artifact view: current heads, history or a head.
    Artifact,
    Invite,
    /// The relay's information document or join policy.
    Info,
    Other,
}

/// Longest error code kept; longer ones are not codes.
const CODE_BYTES: usize = 32;

/// The relay's short error code for a refused request, such as
/// `incremental_reset` or the NIP-01 prefix `invalid`: lowercase ASCII
/// letters, `_` and `-` only, so no identifier, number or text fits.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct Code {
    bytes: [u8; CODE_BYTES],
    len: u8,
}

impl Code {
    fn parse(text: &str) -> Option<Self> {
        let valid = (1..=CODE_BYTES).contains(&text.len())
            && text.as_bytes()[0].is_ascii_lowercase()
            && text
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte == b'_' || byte == b'-');
        valid.then(|| {
            let mut bytes = [0; CODE_BYTES];
            bytes[..text.len()].copy_from_slice(text.as_bytes());
            Self {
                bytes,
                len: u8::try_from(text.len()).unwrap_or(0),
            }
        })
    }

    fn as_str(&self) -> &str {
        std::str::from_utf8(&self.bytes[..usize::from(self.len)]).unwrap_or_default()
    }
}

impl std::fmt::Debug for Code {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.as_str())
    }
}

impl Serialize for Code {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.as_str())
    }
}

impl<'de> Deserialize<'de> for Code {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let text = String::deserialize(deserializer)?;
        Self::parse(&text).ok_or_else(|| serde::de::Error::custom("invalid error code"))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Entry {
    at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    last: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    count: Option<u32>,
    kind: Kind,
    outcome: Outcome,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    status: Option<u16>,
    /// What a window request asked for; see [`Request`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    request: Option<Request>,
    /// The relay's error code for a refused request; see [`Code`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    code: Option<Code>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    active: Option<u32>,
}

impl Entry {
    pub(crate) fn new(kind: Kind, outcome: Outcome) -> Self {
        Self {
            at: unix_ms(),
            last: None,
            count: None,
            kind,
            outcome,
            status: None,
            request: None,
            code: None,
            ms: None,
            active: None,
        }
    }

    pub(crate) fn status(mut self, status: u16) -> Self {
        self.status = Some(status);
        self
    }

    /// Names what the request asked for and, from a refusal's body, the
    /// relay's error code.
    pub(crate) fn request(mut self, request: Option<Request>, body: Option<&[u8]>) -> Self {
        self.request = request;
        self.code = body.and_then(code);
        self
    }

    fn merges(&self, other: &Self) -> bool {
        (
            self.kind,
            self.outcome,
            self.status,
            self.request,
            self.code,
        ) == (
            other.kind,
            other.outcome,
            other.status,
            other.request,
            other.code,
        ) && other.at.saturating_sub(self.at) < MERGE_WINDOW_MS
    }

    fn elapsed(mut self, elapsed: Duration) -> Self {
        self.ms = Some(u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX));
        self
    }
}

fn unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| {
            u64::try_from(since.as_millis()).unwrap_or(u64::MAX)
        })
}

pub(crate) fn reply(status: u16, body: &[u8]) -> Option<Outcome> {
    match status {
        200..=299 => None,
        429 => Some(Outcome::RateLimited),
        503 if body == b"authorization unavailable\n" => Some(Outcome::AuthorizationUnavailable),
        401 if body == b"authentication required\n" => Some(Outcome::Refused),
        403 if matches!(body, b"evidence rejected\n" | b"authorization denied\n") => {
            Some(Outcome::Refused)
        }
        _ => Some(Outcome::Http),
    }
}

/// Longest reply body read for its code; the relay's refusals are short.
const CODE_BODY_BYTES: usize = 4096;

/// The relay's fixed reasons for refusing a read that carry no code, by their
/// fixed start, each with the code kept for it. Only the start is compared,
/// so any detail after it is never read.
const READ_REASONS: &[(&str, &str)] = &[
    ("invalid filters", "invalid_filters"),
    ("invalid JSON body", "invalid_json"),
    ("too many explicit channels", "too_many_channels"),
    ("thread_window cannot mix", "thread_window_mixed"),
    ("at most four thread windows", "too_many_thread_windows"),
    ("mixed search and non-search", "mixed_search"),
    ("search_from ", "invalid_search_from"),
    ("consistency must be", "invalid_consistency"),
    ("before_id ", "invalid_before_id"),
    // As the prefix of its `top_level: ...` reasons.
    ("top_level", "top_level"),
    ("count filter requires", "count_too_broad"),
    ("artifact queries require", "invalid_artifact_query"),
    ("membership", "invalid_membership_query"),
    (
        "read_state_snapshot requires",
        "invalid_read_state_snapshot",
    ),
    ("resolve_thread_roots", "invalid_thread_roots"),
];

/// The relay's error code in a refusal body: a JSON `code`, else the prefix
/// of a JSON `error` or of a plain-text body before its first `:`, as NIP-01
/// prefixes its reasons, else the code of a known reason (`READ_REASONS`).
fn code(body: &[u8]) -> Option<Code> {
    if body.len() > CODE_BODY_BYTES {
        return None;
    }
    let prefix = |text: &str| text.split_once(':').and_then(|(head, _)| Code::parse(head));
    match serde_json::from_slice::<serde_json::Value>(body) {
        Ok(serde_json::Value::Object(fields)) => fields
            .get("code")
            .and_then(serde_json::Value::as_str)
            .and_then(Code::parse)
            .or_else(|| {
                let error = fields.get("error")?.as_str()?;
                prefix(error).or_else(|| Code::parse(error)).or_else(|| {
                    READ_REASONS
                        .iter()
                        .find(|(start, _)| error.starts_with(start))
                        .and_then(|(_, code)| Code::parse(code))
                })
            }),
        Ok(_) => None,
        Err(_) => std::str::from_utf8(body).ok().and_then(prefix),
    }
}

/// What a window request to `path` with `body` asks for. Only the keys of its
/// filters and the artifact view are read.
pub(crate) fn request(path: &str, body: Option<&str>) -> Request {
    match path {
        "/query" => {
            let filters: Vec<serde_json::Map<String, serde_json::Value>> = body
                .and_then(|body| serde_json::from_str(body).ok())
                .unwrap_or_default();
            let view = |filter: &serde_json::Map<String, serde_json::Value>| {
                filter.get("artifact").map(|view| view == "incremental")
            };
            if filters.iter().any(|filter| view(filter) == Some(true)) {
                Request::ArtifactSync
            } else if filters.iter().any(|filter| view(filter).is_some()) {
                Request::Artifact
            } else if filters.iter().any(|filter| filter.contains_key("search")) {
                Request::Search
            } else {
                Request::Query
            }
        }
        "/profiles/search" | "/gifs/search" => Request::Search,
        "/" | "/api/join-policy" => Request::Info,
        _ if path == "/api/invites" || path.starts_with("/api/invites/") => Request::Invite,
        _ => Request::Other,
    }
}

#[derive(Debug)]
pub(crate) struct RequestError {
    pub(crate) message: String,
    outcome: Outcome,
    status: Option<u16>,
}

impl RequestError {
    pub(crate) fn new(message: impl Into<String>, outcome: Outcome) -> Self {
        Self {
            message: message.into(),
            outcome,
            status: None,
        }
    }

    pub(crate) fn transport(message: &str, error: &reqwest::Error) -> Self {
        let outcome = if error.is_timeout() {
            Outcome::Timeout
        } else {
            Outcome::Network
        };
        Self::new(message, outcome)
    }

    pub(crate) fn status(mut self, status: u16) -> Self {
        self.status = Some(status);
        self
    }

    pub(crate) fn entry(&self, kind: Kind) -> Entry {
        Entry {
            status: self.status,
            ..Entry::new(kind, self.outcome)
        }
    }
}

impl From<String> for RequestError {
    fn from(message: String) -> Self {
        let outcome = error(&message);
        Self::new(message, outcome)
    }
}

impl From<&str> for RequestError {
    fn from(message: &str) -> Self {
        Self::new(message, error(message))
    }
}

impl From<RequestError> for String {
    fn from(error: RequestError) -> Self {
        error.message
    }
}

pub(crate) fn error(message: &str) -> Outcome {
    if message == crate::federated_identity::assertion::SIGNED_OUT {
        return Outcome::SignedOut;
    }
    let lower = message.to_ascii_lowercase();
    if lower.contains("timed out") || lower.contains("timeout") {
        Outcome::Timeout
    } else if lower.contains("could not be confirmed")
        || lower.contains("unconfirmed")
        || lower.contains("interrupted")
        || lower.contains("read failed")
        || lower.contains("request failed")
    {
        Outcome::Network
    } else if lower.contains("sign-in")
        || lower.contains("sign in")
        || lower.contains("federated")
        || lower.contains("assertion")
        || lower.contains("organization")
        || lower.contains("authorization")
    {
        Outcome::Auth
    } else if lower.contains("refused") {
        Outcome::Refused
    } else if lower.starts_with("invalid") || lower.contains("unsupported") {
        Outcome::Invalid
    } else {
        Outcome::Other
    }
}

#[derive(Default)]
struct State {
    ring: VecDeque<Entry>,
    dirty: bool,
    next: u64,
    in_flight: BTreeMap<u64, (Kind, Instant)>,
    last_stall: Option<Instant>,
}

impl State {
    fn record(&mut self, entry: Entry) {
        self.dirty = true;
        if entry.kind != Kind::App {
            if let Some(like) = self
                .ring
                .iter_mut()
                .rev()
                .take(MERGE_DEPTH)
                .take_while(|row| row.kind != Kind::App)
                .find(|row| row.merges(&entry))
            {
                like.last = Some(entry.at);
                like.count = Some(like.count.unwrap_or(1).saturating_add(1));
                like.ms = like.ms.max(entry.ms);
                like.active = like.active.max(entry.active);
                return;
            }
        }
        if self.ring.len() == CAPACITY {
            self.ring.pop_front();
        }
        self.ring.push_back(entry);
    }
}

#[derive(Default)]
pub(crate) struct Log(Mutex<State>);

impl Log {
    fn state(&self) -> MutexGuard<'_, State> {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    pub(crate) fn begin(&self, kind: Kind) -> Pending<'_> {
        let mut state = self.state();
        let started = Instant::now();
        let id = state.next;
        state.next += 1;
        state.in_flight.insert(id, (kind, started));
        Pending {
            log: self,
            id: Some(id),
            kind,
            started,
        }
    }

    fn check(&self, now: Instant) {
        let mut state = self.state();
        let Some(&(kind, started)) = state.in_flight.values().next() else {
            return;
        };
        let age = now.saturating_duration_since(started);
        if age < STALLED
            || state
                .last_stall
                .is_some_and(|last| now.saturating_duration_since(last) < STALL_EVERY)
        {
            return;
        }
        state.last_stall = Some(now);
        let active = u32::try_from(state.in_flight.len()).unwrap_or(u32::MAX);
        state.record(Entry {
            active: Some(active),
            ..Entry::new(kind, Outcome::Stalled).elapsed(age)
        });
    }

    fn changes(&self) -> Option<Vec<Entry>> {
        let mut state = self.state();
        std::mem::take(&mut state.dirty).then(|| state.ring.iter().copied().collect())
    }

    #[cfg(test)]
    pub(crate) fn snapshot(&self) -> serde_json::Value {
        serde_json::to_value(&self.state().ring).unwrap()
    }

    fn load(&self, file: &Path) {
        let Ok(metadata) = fs::symlink_metadata(file) else {
            return;
        };
        if !metadata.is_file() || metadata.len() > MAX_FILE_BYTES {
            return;
        }
        let mut text = Vec::new();
        let Ok(input) = File::open(file) else {
            return;
        };
        if input
            .take(MAX_FILE_BYTES + 1)
            .read_to_end(&mut text)
            .is_err()
            || text.len() as u64 > MAX_FILE_BYTES
        {
            return;
        }
        let saved = text
            .split(|byte| *byte == b'\n')
            .rev()
            .filter_map(|line| serde_json::from_slice(line).ok());
        let mut state = self.state();
        let recent = std::mem::take(&mut state.ring);
        let room = CAPACITY - recent.len();
        let saved: Vec<Entry> = saved.take(room).collect();
        state.ring = saved.into_iter().rev().chain(recent).collect();
    }

    fn flush(&self, file: &Path) {
        if let Some(entries) = self.changes() {
            if write(file, &entries).is_err() {
                self.state().dirty = true;
            }
        }
    }
}

fn write(file: &Path, entries: &[Entry]) -> io::Result<()> {
    // Reuse the same staging name after a crash to keep disk use bounded.
    let temporary = file.with_extension("jsonl.tmp");
    match fs::remove_file(&temporary) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut output = io::BufWriter::new(options.open(&temporary)?);
    for entry in entries {
        serde_json::to_writer(&mut output, entry)?;
        output.write_all(b"\n")?;
    }
    output.flush()?;
    drop(output);
    fs::rename(temporary, file)
}

pub(crate) struct Pending<'a> {
    log: &'a Log,
    id: Option<u64>,
    kind: Kind,
    started: Instant,
}

impl Pending<'_> {
    pub(crate) fn finish(mut self, failure: Option<Entry>) {
        let elapsed = self.started.elapsed();
        let mut state = self.log.state();
        if let Some(id) = self.id.take() {
            state.in_flight.remove(&id);
        }
        match failure {
            Some(entry) => state.record(entry.elapsed(elapsed)),
            None if elapsed >= SLOW => {
                state.record(Entry::new(self.kind, Outcome::Slow).elapsed(elapsed))
            }
            None => {}
        }
    }

    pub(crate) fn finish_result<T>(self, result: &Result<T, String>) {
        let failure = result
            .as_ref()
            .err()
            .map(|message| Entry::new(self.kind, error(message)));
        self.finish(failure);
    }
}

impl Drop for Pending<'_> {
    fn drop(&mut self) {
        if let Some(id) = self.id {
            self.log.state().in_flight.remove(&id);
        }
    }
}

pub(crate) fn log() -> &'static Log {
    static LOG: OnceLock<Log> = OnceLock::new();
    LOG.get_or_init(Log::default)
}

pub(crate) fn record(entry: Entry) {
    log().state().record(entry);
}

pub(crate) fn begin(kind: Kind) -> Pending<'static> {
    log().begin(kind)
}

pub(crate) fn start(directory: PathBuf) {
    static STARTED: OnceLock<()> = OnceLock::new();
    if STARTED.set(()).is_err() {
        return;
    }
    record(Entry::new(Kind::App, Outcome::Started));
    let spawned = std::thread::Builder::new()
        .name("relay-failures".into())
        .spawn(move || {
            let file = directory.join(FILE_NAME);
            let log = log();
            log.load(&file);
            if fs::create_dir_all(&directory).is_err() {
                return;
            }
            loop {
                log.check(Instant::now());
                log.flush(&file);
                std::thread::sleep(FLUSH_EVERY);
            }
        });
    if spawned.is_err() {
        eprintln!("Relay failure record unavailable");
    }
}

pub(crate) fn directory(app_data: PathBuf, dev_port: Option<u16>) -> PathBuf {
    // Desktop development worktrees share a bundle identifier. Their Vite
    // ports are stable per worktree and a concurrent launch needs a free port.
    match dev_port {
        Some(port) => app_data.join("relay-diagnostics").join(port.to_string()),
        None => app_data,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_only_the_relay_error_code_of_a_refusal() {
        let named = |body: &str| code(body.as_bytes()).map(|code| code.as_str().to_owned());
        assert_eq!(
            named(r#"{"code":"incremental_reset","reason":"checkpoint_expired"}"#).as_deref(),
            Some("incremental_reset")
        );
        assert_eq!(
            named(r#"{"error":"invalid: unknown filter field \"x\""}"#).as_deref(),
            Some("invalid")
        );
        assert_eq!(
            named(r#"{"error":"rate-limited: quota exceeded; retry in 5s"}"#).as_deref(),
            Some("rate-limited")
        );
        assert_eq!(
            named(r#"{"error":"relay_membership_required"}"#).as_deref(),
            Some("relay_membership_required")
        );
        assert_eq!(named("blocked: you are banned").as_deref(), Some("blocked"));
        // The relay's fixed read refusals without a code, never their detail.
        for (body, expected) in [
            (
                r#"{"error":"invalid filters: unknown variant `x`, expected y"}"#,
                "invalid_filters",
            ),
            (
                r#"{"error":"too many explicit channels"}"#,
                "too_many_channels",
            ),
            (
                r#"{"error":"top_level cursor requires both until and before_id"}"#,
                "top_level",
            ),
            (
                r#"{"error":"mixed search and non-search filters not supported"}"#,
                "mixed_search",
            ),
        ] {
            assert_eq!(named(body).as_deref(), Some(expected), "{body}");
        }
        // Text, numbers, identifiers and long words are not codes.
        for body in [
            r#"{"error":"Something went wrong"}"#,
            r#"{"error":"event 0f3a: not found"}"#,
            r#"{"code":"E400"}"#,
            "authorization unavailable\n",
            "<html>Bad Gateway</html>",
            "[]",
            "",
        ] {
            assert_eq!(named(body), None, "{body}");
        }
        assert_eq!(named(&format!("{}: x", "a".repeat(33))), None);
        assert_eq!(
            named(&format!(r#"{{"error":"invalid: {}"}}"#, "x".repeat(5000))),
            None
        );
    }

    #[test]
    fn names_what_a_window_request_asked_for() {
        let query = |body: &str| request("/query", Some(body));
        assert_eq!(
            query(r##"[{"kinds":[9],"#h":["a"],"limit":5}]"##),
            Request::Query
        );
        assert_eq!(
            query(r#"[{"artifact":"incremental","query":{"type":"x"},"checkpoint":"c"}]"#),
            Request::ArtifactSync
        );
        assert_eq!(
            query(r#"[{"kinds":[30500],"artifact":"current","limit":5}]"#),
            Request::Artifact
        );
        assert_eq!(
            query(r#"[{"kinds":[9],"search":"hello","limit":5}]"#),
            Request::Search
        );
        assert_eq!(request("/query", Some("not json")), Request::Query);
        assert_eq!(request("/profiles/search", Some("{}")), Request::Search);
        assert_eq!(request("/api/invites/redeem", Some("{}")), Request::Invite);
        assert_eq!(request("/api/invites", Some("{}")), Request::Invite);
        assert_eq!(request("/api/invitesx", None), Request::Other);
        assert_eq!(request("/", None), Request::Info);
    }

    #[test]
    fn saves_the_request_and_code_and_merges_only_like_ones() {
        let log = Log::default();
        let refused = |body: &str| {
            Entry::new(Kind::WindowRead, Outcome::Http)
                .status(400)
                .request(Some(Request::ArtifactSync), Some(body.as_bytes()))
        };
        log.begin(Kind::WindowRead)
            .finish(Some(refused(r#"{"code":"incremental_invalid"}"#)));
        log.begin(Kind::WindowRead)
            .finish(Some(refused(r#"{"code":"incremental_invalid"}"#)));
        log.begin(Kind::WindowRead)
            .finish(Some(refused(r#"{"error":"invalid: bad filter"}"#)));
        let saved = log.snapshot();
        let fields: serde_json::Value = saved
            .as_array()
            .unwrap()
            .iter()
            .map(|row| {
                ["count", "kind", "status", "request", "code"]
                    .iter()
                    .map(|field| row[*field].clone())
                    .collect::<serde_json::Value>()
            })
            .collect();
        assert_eq!(
            fields,
            serde_json::json!([
                [
                    2,
                    "window-read",
                    400,
                    "artifact-sync",
                    "incremental_invalid"
                ],
                [null, "window-read", 400, "artifact-sync", "invalid"]
            ])
        );
        let mut text = saved[1].clone();
        text["code"] = "private message".into();
        assert!(serde_json::from_value::<Entry>(text).is_err());
    }

    #[test]
    fn parallel_development_launches_keep_independent_files() {
        let data = tempfile::tempdir().unwrap();
        let mut files = Vec::new();
        for (port, status) in [(4100, 429), (4200, 503)] {
            let directory = directory(data.path().into(), Some(port));
            fs::create_dir_all(&directory).unwrap();
            let file = directory.join(FILE_NAME);
            write(
                &file,
                &[Entry::new(Kind::WindowRead, Outcome::Http).status(status)],
            )
            .unwrap();
            files.push((file, status));
        }
        for (file, status) in files {
            let row: Entry = serde_json::from_slice(&fs::read(file).unwrap()).unwrap();
            assert_eq!(row.status, Some(status));
        }
    }

    #[test]
    fn rotates_the_private_file_and_keeps_the_newest_rows_after_restart() {
        let directory = tempfile::tempdir().unwrap();
        let file = directory.path().join(FILE_NAME);
        let first = Log::default();
        let oldest_status = 400;
        let total = 450;
        for status in oldest_status..oldest_status + total {
            first
                .state()
                .record(Entry::new(Kind::WindowRead, Outcome::Http).status(status));
        }
        // An interrupted write may leave a staging file with old permissions.
        fs::write(file.with_extension("jsonl.tmp"), "interrupted").unwrap();
        first.flush(&file);

        let second = Log::default();
        second
            .state()
            .record(Entry::new(Kind::App, Outcome::Started));
        second.load(&file);
        let recent = Entry::new(Kind::WindowRead, Outcome::Http).status(oldest_status + total - 1);
        second.state().record(recent);
        second.flush(&file);

        let text = fs::read_to_string(&file).unwrap();
        let rows: Vec<Entry> = text
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(rows.len(), 400);
        assert_eq!(rows[0].status, Some(452));
        assert_eq!(rows[397].status, recent.status);
        assert_eq!(
            (rows[398].kind, rows[398].outcome),
            (Kind::App, Outcome::Started)
        );
        assert_eq!(rows[399], recent);
        assert!(text.len() < MAX_FILE_BYTES as usize);
        assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 1);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&file).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
    }

    #[test]
    fn records_a_stall_at_most_once_per_interval() {
        let log = Log::default();
        let now = Instant::now();
        let stuck = log.begin(Kind::Auth);
        let later = log.begin(Kind::WindowSend);
        log.check(now + STALLED / 2);
        assert!(log.changes().is_none());
        log.check(now + STALLED + Duration::from_secs(1));
        log.check(now + STALLED + Duration::from_secs(2));
        let rows = log.changes().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(
            (rows[0].kind, rows[0].outcome, rows[0].active),
            (Kind::Auth, Outcome::Stalled, Some(2))
        );
        assert!(rows[0].ms.unwrap() >= 30_000);
        drop((stuck, later));
        log.check(now + STALLED + STALL_EVERY + Duration::from_secs(1));
        assert!(log.changes().is_none());
    }

    #[test]
    fn counts_repeated_failures_within_the_time_window() {
        let log = Log::default();
        let start = unix_ms();
        for second in 0..601 {
            log.state().record(Entry {
                at: start + second * 1_000,
                ..Entry::new(Kind::Connection, Outcome::Closed)
            });
        }
        let rows = log.changes().unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!((rows[0].at, rows[0].count), (start, Some(600)));
        assert_eq!(rows[0].last, Some(start + 599_000));
        assert_eq!(rows[1].count, None);
    }
}
