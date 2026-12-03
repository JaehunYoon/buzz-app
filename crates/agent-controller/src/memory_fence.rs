//! What lets Delete tell the memory writes an agent may still have in flight
//! from the entries it can see. Every `mem/` write is recorded in a journal,
//! durably, before it is sent, and updated with the community's answer; a
//! lock shared by writers and held exclusively by Delete (see
//! `AppAgents::hold_removal`) keeps new writes out while it cleans up; and a
//! device-wide lock orders writes against plugins claiming a namespace.
use serde::{Deserialize, Serialize};
use std::fs::{File, OpenOptions};
use std::path::{Path, PathBuf};

type Result<T> = std::result::Result<T, String>;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WriteState {
    /// Signed and recorded, not known to be stored or refused.
    Pending,
    /// The community answered that it accepted exactly this event.
    Confirmed,
    /// The community refused exactly this event.
    Refused,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WriteKind {
    #[default]
    Data,
    /// A cleanup deletion Delete signed itself.
    Tombstone,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct JournalEntry {
    pub relay: String,
    pub pubkey: String,
    pub slug: String,
    /// The plugin that claimed the slug's namespace and wrote it. None for a
    /// write no claim covered when it was admitted.
    pub plugin: Option<String>,
    pub event_id: String,
    pub created_at: u64,
    #[serde(default)]
    pub kind: WriteKind,
    pub state: WriteState,
    /// A tombstone's whole signed event, so a crash resends it, never a
    /// replacement.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub event: Option<serde_json::Value>,
}
impl JournalEntry {
    fn unmanaged_and_settled(&self) -> bool {
        self.kind == WriteKind::Data && self.plugin.is_none() && self.state != WriteState::Pending
    }
}

/// A plain file name for an agent's pubkey, which is hex.
fn file_stem(pubkey: &str) -> Result<&str> {
    if pubkey.len() == 64 && pubkey.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        Ok(pubkey)
    } else {
        Err("Invalid agent identity".into())
    }
}

fn private_file() -> OpenOptions {
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
}

fn sync_dir(dir: &Path) {
    #[cfg(unix)]
    if let Ok(dir) = File::open(dir) {
        let _ = dir.sync_all();
    }
    #[cfg(not(unix))]
    let _ = dir;
}

/// The lock that orders writes against plugins claiming a namespace: a write
/// holds it shared while it reads the claims and records itself, and a claim
/// holds it exclusively as it is saved. Blocks until it is free.
#[allow(clippy::incompatible_msrv)] // `File` locking, as `AppAgents::lock` does.
pub fn lock_memory_claims(root: &Path, exclusive: bool) -> Result<File> {
    std::fs::create_dir_all(root).map_err(|_| "Could not create agent storage")?;
    let file = private_file()
        .open(root.join("memory-claims.lock"))
        .map_err(|_| "Could not open the memory claims lock")?;
    let locked = if exclusive {
        file.lock()
    } else {
        file.lock_shared()
    };
    locked.map_err(|_| "Could not lock memory claims")?;
    Ok(file)
}

/// Marks an agent's history of communities whole. Versioned, as an earlier
/// build let its page write `.complete.json` with no proof.
const COMPLETE: &str = ".complete.v2.json";

/// Each agent's journal of memory writes, one file per agent under
/// `memory-journal/`, replaced whole under a lock so a crash leaves a
/// complete copy.
#[derive(Clone, Debug)]
pub struct MemoryJournal {
    dir: PathBuf,
}
impl MemoryJournal {
    pub fn new(root: &Path) -> Self {
        Self {
            dir: root.join("memory-journal"),
        }
    }

    /// Runs `change` on the agent's saved list at `name` under its lock, and
    /// saves what it leaves, through a file synced before it replaces the old.
    #[allow(clippy::incompatible_msrv)] // `File` locking, as `AppAgents::lock` does.
    fn edit<L, T>(
        &self,
        pubkey: &str,
        name: &str,
        change: impl FnOnce(&mut Vec<L>) -> Result<T>,
        keep: impl Fn(&L) -> bool,
    ) -> Result<T>
    where
        L: Serialize + serde::de::DeserializeOwned,
    {
        let stem = file_stem(pubkey)?;
        std::fs::create_dir_all(&self.dir).map_err(|_| "Could not create the memory journal")?;
        let lock = private_file()
            .open(self.dir.join(format!("{stem}.lock")))
            .map_err(|_| "Could not open the memory journal lock")?;
        lock.lock()
            .map_err(|_| "Could not lock the memory journal")?;
        let path = self.dir.join(format!("{stem}{name}"));
        let mut saved: Vec<L> = match std::fs::read(&path) {
            Ok(bytes) => {
                serde_json::from_slice(&bytes).map_err(|_| "The memory journal is malformed")?
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(_) => return Err("Could not read the memory journal".into()),
        };
        let result = change(&mut saved)?;
        saved.retain(keep);
        let bytes =
            serde_json::to_vec(&saved).map_err(|_| "Could not encode the memory journal")?;
        let temp = path.with_extension("tmp");
        let mut file = private_file()
            .open(&temp)
            .map_err(|_| "Could not save the memory journal")?;
        file.set_len(0)
            .and_then(|()| std::io::Write::write_all(&mut file, &bytes))
            .and_then(|()| file.sync_all())
            .map_err(|_| "Could not save the memory journal")?;
        std::fs::rename(&temp, &path).map_err(|_| "Could not save the memory journal")?;
        sync_dir(&self.dir);
        Ok(result)
    }

    fn update<T>(
        &self,
        pubkey: &str,
        change: impl FnOnce(&mut Vec<JournalEntry>) -> Result<T>,
    ) -> Result<T> {
        self.edit(pubkey, ".json", change, |entry| {
            !entry.unmanaged_and_settled()
        })
    }

    /// Notes that the agent was in each community of `relays`, for as long as
    /// its key lasts: a community it leaves, or whose row is dropped, stays on
    /// the list, as what it wrote there can only be deleted with its key.
    /// `complete` says the list is the whole of them from now on: true only
    /// for a key generated here, on its first save, as nothing else shows
    /// which communities a key was in elsewhere or before this was kept.
    pub fn note_communities(&self, pubkey: &str, relays: &[String], complete: bool) -> Result<()> {
        if !relays.is_empty() {
            self.edit(
                pubkey,
                ".communities.json",
                |saved: &mut Vec<String>| {
                    for relay in relays {
                        if !saved.contains(relay) {
                            saved.push(relay.clone());
                        }
                    }
                    Ok(())
                },
                |_| true,
            )?;
        }
        if complete {
            self.edit(
                pubkey,
                COMPLETE,
                |saved: &mut Vec<bool>| {
                    *saved = vec![true];
                    Ok(())
                },
                |_| true,
            )?;
        }
        Ok(())
    }

    /// Every community the agent was in, as far as this device has seen it,
    /// and whether that is certainly all of them.
    pub fn communities(&self, pubkey: &str) -> Result<(Vec<String>, bool)> {
        let relays = self.edit(
            pubkey,
            ".communities.json",
            |saved: &mut Vec<String>| Ok(saved.clone()),
            |_| true,
        )?;
        let complete = self.edit(
            pubkey,
            COMPLETE,
            |saved: &mut Vec<bool>| Ok(saved.first() == Some(&true)),
            |_| true,
        )?;
        Ok((relays, complete))
    }

    /// Durably records `entry`; returns once it is on disk.
    pub fn record(&self, entry: JournalEntry) -> Result<()> {
        self.update(&entry.pubkey.clone(), |entries| {
            entries.push(entry);
            Ok(())
        })
    }

    /// Sets what the community answered for the event `event_id`.
    pub fn settle(&self, pubkey: &str, event_id: &str, state: WriteState) -> Result<()> {
        self.update(pubkey, |entries| {
            for entry in entries
                .iter_mut()
                .filter(|entry| entry.event_id == event_id)
            {
                entry.state = state;
            }
            Ok(())
        })
    }

    /// The agent's entries, only those in the community `relay` when given.
    pub fn entries(&self, pubkey: &str, relay: Option<&str>) -> Result<Vec<JournalEntry>> {
        self.update(pubkey, |entries| {
            Ok(entries
                .iter()
                .filter(|entry| relay.is_none_or(|relay| entry.relay == relay))
                .cloned()
                .collect())
        })
    }

    /// Drops the agent's journal once its key is gone.
    pub fn forget(&self, pubkey: &str) {
        if let Ok(stem) = file_stem(pubkey) {
            for name in [".json", ".communities.json", COMPLETE, ".complete.json"] {
                let _ = std::fs::remove_file(self.dir.join(format!("{stem}{name}")));
            }
        }
    }

    /// The tombstone event for `slug` that Delete signs, newer than `after`
    /// and than every data write possibly live there, recorded before it is
    /// returned. A tombstone already recorded and not refused is returned
    /// again, unchanged, while it is newer than all of them: a crash resends
    /// the same event, never a replacement. Whether it was recorded earlier
    /// comes with it: that send may have landed, whatever this one answers.
    pub fn prepare_tombstone(
        &self,
        pubkey: &str,
        relay: &str,
        slug: &str,
        after: u64,
        sign: impl FnOnce(u64) -> Result<serde_json::Value>,
    ) -> Result<(serde_json::Value, bool)> {
        self.update(pubkey, |entries| {
            let here = |entry: &&JournalEntry| entry.relay == relay && entry.slug == slug;
            let newest_write = entries
                .iter()
                .filter(here)
                .filter(|entry| entry.kind == WriteKind::Data && entry.state != WriteState::Refused)
                .map(|entry| entry.created_at)
                .max()
                .unwrap_or(0);
            let after = after.max(newest_write);
            if let Some(event) = entries.iter().filter(here).find_map(|entry| {
                (entry.kind == WriteKind::Tombstone
                    && entry.state != WriteState::Refused
                    && entry.created_at > after)
                    .then(|| entry.event.clone())
                    .flatten()
            }) {
                return Ok((event, true));
            }
            let event = sign(after)?;
            let (id, created_at) = (
                event.get("id").and_then(serde_json::Value::as_str),
                event.get("created_at").and_then(serde_json::Value::as_u64),
            );
            let (Some(id), Some(created_at)) = (id, created_at) else {
                return Err("Invalid agent event".into());
            };
            if created_at <= after {
                return Err("The tombstone is not newer than every write it must cover".into());
            }
            entries.push(JournalEntry {
                relay: relay.to_owned(),
                pubkey: pubkey.to_owned(),
                slug: slug.to_owned(),
                plugin: None,
                event_id: id.to_owned(),
                created_at,
                kind: WriteKind::Tombstone,
                state: WriteState::Pending,
                event: Some(event.clone()),
            });
            Ok((event, false))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PUBKEY: &str = "ab";
    const RELAY: &str = "wss://relay.example";

    fn pubkey() -> String {
        PUBKEY.repeat(32)
    }
    fn write(slug: &str, id: &str, created_at: u64, plugin: Option<&str>) -> JournalEntry {
        JournalEntry {
            relay: RELAY.into(),
            pubkey: pubkey(),
            slug: slug.into(),
            plugin: plugin.map(Into::into),
            event_id: id.into(),
            created_at,
            kind: WriteKind::Data,
            state: WriteState::Pending,
            event: None,
        }
    }
    fn event(id: &str, created_at: u64) -> serde_json::Value {
        serde_json::json!({"id": id, "created_at": created_at})
    }

    #[test]
    fn records_settles_and_forgets_writes() {
        let dir = tempfile::tempdir().unwrap();
        let journal = MemoryJournal::new(dir.path());
        assert!(journal.entries(&pubkey(), None).unwrap().is_empty());
        journal
            .record(write("mem/a/x", "1", 10, Some("a")))
            .unwrap();
        journal.record(write("mem/b/x", "2", 11, None)).unwrap();
        journal
            .settle(&pubkey(), "1", WriteState::Confirmed)
            .unwrap();
        journal.settle(&pubkey(), "2", WriteState::Refused).unwrap();
        // A settled write no plugin owned is no longer of any use.
        let kept = journal.entries(&pubkey(), Some(RELAY)).unwrap();
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].state, WriteState::Confirmed);
        assert!(journal
            .entries(&pubkey(), Some("wss://other.example"))
            .unwrap()
            .is_empty());
        journal.forget(&pubkey());
        assert!(journal.entries(&pubkey(), None).unwrap().is_empty());
        assert!(journal.record(write("mem/a/x", "1", 1, None)).is_ok());
        assert!(MemoryJournal::new(dir.path())
            .entries("../x", None)
            .is_err());
    }

    #[test]
    fn a_crash_after_signing_resends_the_same_tombstone() {
        let dir = tempfile::tempdir().unwrap();
        let journal = MemoryJournal::new(dir.path());
        journal
            .record(write("mem/a/x", "1", 50, Some("a")))
            .unwrap();
        let (first, replayed) = journal
            .prepare_tombstone(&pubkey(), RELAY, "mem/a/x", 40, |after| {
                assert_eq!(after, 50);
                Ok(event("t1", after + 1))
            })
            .unwrap();
        assert!(!replayed);
        // Restarted: the same event comes back, nothing is signed.
        let (again, replayed) = MemoryJournal::new(dir.path())
            .prepare_tombstone(&pubkey(), RELAY, "mem/a/x", 40, |_| {
                panic!("signed a replacement")
            })
            .unwrap();
        assert_eq!(first, again);
        assert!(replayed);
        // A write recorded since needs a newer one.
        journal
            .record(write("mem/a/x", "2", 90, Some("a")))
            .unwrap();
        let (newer, _) = journal
            .prepare_tombstone(&pubkey(), RELAY, "mem/a/x", 0, |after| {
                Ok(event("t2", after + 1))
            })
            .unwrap();
        assert_eq!(newer["created_at"], 91);
        // A refused tombstone is replaced; one not newer than its writes is refused.
        journal
            .settle(&pubkey(), "t2", WriteState::Refused)
            .unwrap();
        let (replaced, _) = journal
            .prepare_tombstone(&pubkey(), RELAY, "mem/a/x", 0, |after| {
                Ok(event("t3", after + 1))
            })
            .unwrap();
        assert_eq!(replaced["id"], "t3");
        assert!(journal
            .prepare_tombstone(&pubkey(), RELAY, "mem/a/y", 7, |after| Ok(event(
                "t4", after
            )))
            .is_err());
    }

    #[test]
    fn every_community_an_agent_was_in_stays_listed_until_its_key_goes() {
        let dir = tempfile::tempdir().unwrap();
        let journal = MemoryJournal::new(dir.path());
        assert_eq!(journal.communities(&pubkey()).unwrap(), (vec![], false));
        journal
            .note_communities(&pubkey(), &[RELAY.into(), "wss://b.example".into()], false)
            .unwrap();
        journal
            .note_communities(&pubkey(), &[RELAY.into()], false)
            .unwrap();
        assert_eq!(
            journal.communities(&pubkey()).unwrap(),
            (vec![RELAY.into(), "wss://b.example".into()], false)
        );
        journal.note_communities(&pubkey(), &[], true).unwrap();
        assert!(journal.communities(&pubkey()).unwrap().1);
        journal.forget(&pubkey());
        assert_eq!(journal.communities(&pubkey()).unwrap(), (vec![], false));
    }
}
