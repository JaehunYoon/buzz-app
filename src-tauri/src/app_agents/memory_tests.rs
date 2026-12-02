//! Memory writes and deletions against a community on loopback: the real
//! `post_event`, `read_at`, journal and removal lock, with only the community
//! scripted.
use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::{oneshot, Notify};

const TABLES: &str = "ngoodger.private-tables";
const SLUG: &str = "mem/ngoodger_private-tables/projects/0";
const CLAIM: &str = "buzz.agents.registered-memory.v1:mem/ngoodger_private-tables";
const ROW: &str = "wss://relay.example";

/// How the community answers a POST to `/events`.
#[derive(Clone)]
enum Reply {
    /// Stores the event and says so.
    Accept,
    /// Answers `accepted: false` for this event's id.
    Decline,
    /// A bare status with no body, as a proxy sends. `/query` says whether the
    /// relay has the event.
    Bare(u16),
    /// Closes the connection without answering.
    LoseReceipt,
}

#[derive(Default)]
struct State {
    /// The events POSTed, in order.
    posted: Mutex<Vec<Value>>,
    /// What `/query` answers.
    head: Mutex<Vec<Value>>,
    reply: Mutex<Option<Reply>>,
    /// The next `/events` answer waits for this.
    hold: Mutex<Option<oneshot::Receiver<()>>>,
    received: Notify,
    queries: AtomicUsize,
}

struct Community {
    origin: String,
    state: Arc<State>,
}
impl Community {
    async fn start() -> Self {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let state = Arc::new(State::default());
        *state.reply.lock().unwrap() = Some(Reply::Accept);
        let served = state.clone();
        tokio::spawn(async move {
            loop {
                let Ok((socket, _)) = listener.accept().await else {
                    return;
                };
                tokio::spawn(serve(socket, served.clone()));
            }
        });
        Self { origin, state }
    }
    fn reply(&self, reply: Reply) {
        *self.state.reply.lock().unwrap() = Some(reply);
    }
    fn serves(&self, events: Vec<Value>) {
        *self.state.head.lock().unwrap() = events;
    }
    fn hold(&self) -> oneshot::Sender<()> {
        let (release, held) = oneshot::channel();
        *self.state.hold.lock().unwrap() = Some(held);
        release
    }
    fn posted(&self) -> Vec<Value> {
        self.state.posted.lock().unwrap().clone()
    }
    fn posted_ids(&self) -> Vec<String> {
        self.posted()
            .iter()
            .map(|event| event["id"].as_str().unwrap().to_owned())
            .collect()
    }
}

async fn serve(mut socket: tokio::net::TcpStream, state: Arc<State>) {
    let mut head = Vec::new();
    while !head.ends_with(b"\r\n\r\n") {
        let Ok(byte) = socket.read_u8().await else {
            return;
        };
        head.push(byte);
    }
    let text = String::from_utf8(head).unwrap();
    let path = text.split_whitespace().nth(1).unwrap().to_owned();
    let length: usize = text
        .lines()
        .find_map(|line| {
            line.to_ascii_lowercase()
                .strip_prefix("content-length: ")
                .map(str::to_owned)
        })
        .and_then(|length| length.parse().ok())
        .unwrap_or(0);
    let mut body = vec![0; length];
    socket.read_exact(&mut body).await.unwrap();
    let respond = |status: u16, body: String| {
        format!(
            "HTTP/1.1 {status} X\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
    };
    if path == "/query" {
        state.queries.fetch_add(1, Ordering::SeqCst);
        let body = Value::Array(state.head.lock().unwrap().clone()).to_string();
        let _ = socket.write_all(respond(200, body).as_bytes()).await;
        return;
    }
    let event: Value = serde_json::from_slice(&body).unwrap();
    let id = event["id"].as_str().unwrap().to_owned();
    let reply = state.reply.lock().unwrap().clone().unwrap();
    state.posted.lock().unwrap().push(event);
    state.received.notify_one();
    let held = state.hold.lock().unwrap().take();
    if let Some(held) = held {
        let _ = held.await;
    }
    let answer = match reply {
        Reply::Accept => respond(
            200,
            serde_json::json!({"event_id": id, "accepted": true, "message": ""}).to_string(),
        ),
        Reply::Decline => respond(
            200,
            serde_json::json!({"event_id": id, "accepted": false, "message": "no"}).to_string(),
        ),
        Reply::Bare(status) => respond(status, String::new()),
        Reply::LoseReceipt => return,
    };
    let _ = socket.write_all(answer.as_bytes()).await;
}

struct Fixture {
    _dir: tempfile::TempDir,
    agents: AppAgents,
    claims: AgentState,
    agent: AppAgent,
    key: Arc<Secret>,
    owner: Arc<Secret>,
    evidence: Admission,
    community: Community,
    path: PathBuf,
}
impl Fixture {
    /// An agent whose Delete started, in a community on loopback.
    async fn deleting() -> Self {
        Self::with(true).await
    }
    async fn with(deleting: bool) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let key = Arc::new(Secret::generate().unwrap());
        let owner = Arc::new(Secret::generate().unwrap());
        let agent = AppAgent {
            pubkey: key.pubkey().into(),
            relay: ROW.into(),
            owner: owner.pubkey().into(),
            auth: "[]".into(),
            agent_type: "p/t".into(),
            name: "Ada".into(),
            picture: None,
            profile: None,
            about: None,
            deleted: false,
            deleting,
            home: None,
            joining: false,
            protection: None,
            protection_revision: 0,
        };
        let path = dir.path().join("agents/identities.json");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, serde_json::to_vec(&[&agent]).unwrap()).unwrap();
        let evidence = AgentTokens::unconfigured()
            .authorize(&agent, &key, Stamp::default())
            .await
            .unwrap();
        Self {
            agents: AppAgents::open(path.clone()),
            claims: AgentState::new(Ok(dir.path().join("agents/state"))),
            agent,
            key,
            owner,
            evidence,
            community: Community::start().await,
            path,
            _dir: dir,
        }
    }
    /// The agent as it reaches the community on loopback.
    fn via(&self) -> AppAgent {
        AppAgent {
            relay: self.community.origin.clone(),
            ..self.agent.clone()
        }
    }
    fn write(&self, slug: &str, body: Option<&str>, writer: Option<&str>) -> Write {
        Write {
            slug: slug.into(),
            body: body.map(Into::into),
            after: 0,
            writer: writer.map(Into::into),
        }
    }
    async fn remember(&self, write: Write) -> Result<Value, String> {
        remember_memory(
            &self.agents,
            &self.claims,
            &self.agent,
            &self.key,
            &self.evidence,
            &self.via(),
            write,
        )
        .await
    }
    fn removal(&self) -> Arc<Removal> {
        Arc::new(
            self.agents
                .hold_removal(&self.agent.pubkey, &self.agent.relay)
                .unwrap(),
        )
    }
    async fn tombstone(
        &self,
        removal: Arc<Removal>,
        head: Option<&str>,
        after: u64,
    ) -> Result<Value, String> {
        tombstone_memory(
            &self.agents,
            removal,
            &self.agent,
            &self.key,
            &self.evidence,
            &self.via(),
            SLUG,
            head.map(Into::into),
            after,
        )
        .await
    }
    /// An entry as the community stores it: live, or a deletion.
    fn entry(&self, body: Option<&str>, at: u64) -> Value {
        self.key
            .memory_event(self.owner.pubkey(), SLUG, body, at)
            .unwrap()
    }
    fn journal(&self) -> Vec<JournalEntry> {
        self.agents
            .memory_entries(&self.agent.pubkey, Some(ROW))
            .unwrap()
    }
    fn write_down(&self, entry: &Value, state: WriteState) {
        self.agents
            .memory_journal()
            .unwrap()
            .record(JournalEntry {
                relay: ROW.into(),
                pubkey: self.agent.pubkey.clone(),
                slug: SLUG.into(),
                plugin: Some(TABLES.into()),
                event_id: entry["id"].as_str().unwrap().into(),
                created_at: entry["created_at"].as_u64().unwrap(),
                kind: WriteKind::Data,
                state,
                event: None,
            })
            .unwrap();
    }
    fn can_take_removal(&self) -> bool {
        AppAgents::open(self.path.clone())
            .hold_removal_within(&self.agent.pubkey, ROW, Duration::ZERO)
            .is_ok()
    }
    fn tombstones(&self) -> Vec<JournalEntry> {
        self.journal()
            .into_iter()
            .filter(|entry| entry.kind == WriteKind::Tombstone)
            .collect()
    }
}

#[tokio::test]
async fn a_changed_live_entry_sends_no_tombstone_and_keeps_the_key() {
    let f = Fixture::deleting().await;
    let read = f.entry(Some("{}"), 10);
    f.write_down(&read, WriteState::Confirmed);
    // Between that read and the guarded one, another entry took its place.
    let newer = f.entry(Some("changed"), 20);
    f.community.serves(vec![newer]);
    let removal = f.removal();
    let error = f
        .tombstone(removal.clone(), read["id"].as_str(), 10)
        .await
        .unwrap_err();
    assert!(
        error.contains("changed while it was being deleted"),
        "{error}"
    );
    assert!(f.community.posted().is_empty());
    assert!(f.tombstones().is_empty());
    // Nothing removed the key: the row is intact and its removal still held.
    assert!(!f.agents.list().unwrap()[0].deleted);
    assert!(!f.can_take_removal());
    // Nothing live where the read saw none, either.
    f.community.serves(vec![f.entry(Some("late"), 21)]);
    assert!(f.tombstone(removal, None, 10).await.is_err());
    assert!(f.community.posted().is_empty());
}

#[tokio::test]
async fn the_removal_stays_held_until_the_tombstone_is_journaled_through_a_delayed_answer() {
    let f = Fixture::deleting().await;
    let read = f.entry(Some("{}"), 10);
    f.write_down(&read, WriteState::Confirmed);
    f.community.serves(vec![read.clone()]);
    let release = f.community.hold();
    let removal = f.removal();
    let publishing = f.tombstone(removal.clone(), read["id"].as_str(), 10);
    let during = async {
        f.community.state.received.notified().await;
        // The relay has the event, and has not answered.
        let [tombstone] = f.tombstones().try_into().unwrap();
        assert_eq!(tombstone.state, WriteState::Pending);
        assert_eq!(f.community.posted_ids(), [tombstone.event_id.as_str()]);
        // Another writer is kept out, and so is another copy's removal, even
        // once the page lets go of its hold.
        drop(removal);
        assert!(f.agents.admit_write(&f.agent.pubkey, ROW).is_err());
        assert!(!f.can_take_removal());
        release.send(()).unwrap();
        // Another copy's removal gets in only once the lock is let go, and
        // by then the outcome is journaled.
        let (copy, pubkey) = (AppAgents::open(f.path.clone()), f.agent.pubkey.clone());
        let journal = tokio::task::spawn_blocking(move || loop {
            if copy
                .hold_removal_within(&pubkey, ROW, Duration::ZERO)
                .is_ok()
            {
                return copy.memory_entries(&pubkey, Some(ROW)).unwrap();
            }
            std::thread::sleep(Duration::from_millis(1));
        })
        .await
        .unwrap();
        let [tombstone] = journal
            .into_iter()
            .filter(|entry| entry.kind == WriteKind::Tombstone)
            .collect::<Vec<_>>()
            .try_into()
            .unwrap();
        assert_eq!(tombstone.state, WriteState::Confirmed);
    };
    let (result, ()) = tokio::join!(publishing, during);
    assert!(result.unwrap()["created_at"].as_u64().unwrap() > 10);
}

#[tokio::test]
async fn a_lost_receipt_sends_the_original_signed_tombstone_again() {
    let f = Fixture::deleting().await;
    let read = f.entry(Some("{}"), 10);
    f.write_down(&read, WriteState::Confirmed);
    f.community.serves(vec![read.clone()]);
    f.community.reply(Reply::LoseReceipt);
    let error = f
        .tombstone(f.removal(), read["id"].as_str(), 10)
        .await
        .unwrap_err();
    assert!(error.contains("unconfirmed"), "{error}");
    assert!(f.can_take_removal());
    let [first] = f.tombstones().try_into().unwrap();
    assert_eq!(first.state, WriteState::Pending);

    // The community did store it; the retry reads it, and sends the same
    // event, which a refusal now does not turn into a refusal of the first.
    let stored = f.community.posted()[0].clone();
    f.community.serves(vec![stored]);
    f.community.reply(Reply::Decline);
    assert!(f.tombstone(f.removal(), None, 10).await.is_err());
    assert_eq!(f.tombstones()[0].state, WriteState::Pending);
    f.community.reply(Reply::Accept);
    f.tombstone(f.removal(), None, 10).await.unwrap();
    assert_eq!(
        f.community.posted_ids(),
        [
            first.event_id.clone(),
            first.event_id.clone(),
            first.event_id.clone()
        ]
    );
    assert_eq!(f.tombstones().len(), 1);
    assert_eq!(f.tombstones()[0].state, WriteState::Confirmed);
}

#[tokio::test]
async fn a_bare_409_leaves_a_write_pending_until_a_later_read_shows_its_event() {
    let f = Fixture::with(false).await;
    f.claims.add(CLAIM, TABLES).unwrap();
    // An intermediary answers 409 and the relay commits afterwards.
    f.community.reply(Reply::Bare(409));
    let error = f
        .remember(f.write(SLUG, Some("{}"), Some(TABLES)))
        .await
        .unwrap_err();
    assert!(error.contains("status 409"), "{error}");
    let [write] = f.journal().try_into().unwrap();
    assert_eq!(
        (write.state, write.plugin.as_deref()),
        (WriteState::Pending, Some(TABLES))
    );
    let posted = f.community.posted()[0].clone();
    assert_eq!(posted["id"], write.event_id.as_str());

    // An owner read before the commit finds nothing, and settles nothing.
    f.community.serves(vec![]);
    f.agents.begin_delete(&f.agent.pubkey).unwrap();
    let read = read(
        &f.via(),
        &f.key,
        None,
        &[serde_json::json!({"kinds": [30174]})],
    )
    .await
    .unwrap();
    assert_eq!(read, serde_json::json!([]));
    assert_eq!(f.journal()[0].state, WriteState::Pending);
    assert!(!f.agents.list().unwrap()[0].deleted);

    // The commit lands. Deleting where nothing was live is refused now, the
    // key kept, and the exact event id reconciles it.
    f.community.serves(vec![posted.clone()]);
    f.community.reply(Reply::Accept);
    let removal = f.removal();
    assert!(f.tombstone(removal.clone(), None, 0).await.is_err());
    assert_eq!(f.journal()[0].state, WriteState::Pending);
    f.tombstone(
        removal,
        posted["id"].as_str(),
        posted["created_at"].as_u64().unwrap(),
    )
    .await
    .unwrap();
    let journal = f.journal();
    let data = journal.iter().find(|e| e.kind == WriteKind::Data).unwrap();
    assert_eq!(data.state, WriteState::Confirmed);
    assert_eq!(f.tombstones().len(), 1);
}

#[tokio::test]
async fn only_this_events_own_receipt_refuses_it() {
    for (reply, refused) in [
        (Reply::Decline, true),
        (Reply::Bare(400), false),
        (Reply::Bare(403), false),
        (Reply::Bare(422), false),
        (Reply::Bare(500), false),
        (Reply::LoseReceipt, false),
    ] {
        let f = Fixture::with(false).await;
        f.claims.add(CLAIM, TABLES).unwrap();
        f.community.reply(reply);
        assert!(f
            .remember(f.write(SLUG, Some("{}"), Some(TABLES)))
            .await
            .is_err());
        let [write] = f.journal().try_into().unwrap();
        assert_eq!(
            write.state,
            if refused {
                WriteState::Refused
            } else {
                WriteState::Pending
            }
        );
    }
}

#[tokio::test]
async fn a_write_is_confirmed_by_its_own_receipt_and_never_sent_when_refused_before() {
    let f = Fixture::with(false).await;
    f.claims.add(CLAIM, TABLES).unwrap();
    f.remember(f.write(SLUG, Some("{}"), Some(TABLES)))
        .await
        .unwrap();
    assert_eq!(f.journal()[0].state, WriteState::Confirmed);
    let sent = f.community.posted().len();
    // Refused by the claim, it is neither journaled nor sent.
    assert!(f.remember(f.write(SLUG, Some("{}"), None)).await.is_err());
    assert_eq!(f.journal().len(), 1);
    assert_eq!(f.community.posted().len(), sent);
}

#[test]
fn only_the_host_that_bound_the_secret_names_a_writer() {
    let host = AppAgentHost::new(
        Err("unused".into()),
        Err("unused".into()),
        true,
        AgentTokens::unconfigured(),
    );
    let writer = |secret: &str| Writer {
        plugin: TABLES.into(),
        secret: secret.into(),
    };
    assert_eq!(host.authenticated(None), Ok(None));
    assert!(host.authenticated(Some(writer(&"s".repeat(32)))).is_err());
    *host.writers() = Some("s".repeat(32));
    assert_eq!(
        host.authenticated(Some(writer(&"s".repeat(32)))),
        Ok(Some(TABLES.into()))
    );
    assert!(host.authenticated(Some(writer(&"t".repeat(32)))).is_err());
    assert!(host.authenticated(Some(writer("s"))).is_err());
    // A new page starts with none bound.
    host.page_load();
    assert!(host.authenticated(Some(writer(&"s".repeat(32)))).is_err());
}
