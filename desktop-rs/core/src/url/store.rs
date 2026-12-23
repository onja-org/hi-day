//! Where URL sessions wait to sync — the counterpart of `store.ts`,
//! `migrations.ts`, `sync-queue.ts` and `older-backend-fallback.ts`. Same
//! file (`url-sessions.sqlite`), schema and migration ids, so the Electron
//! agent's database opens as it is.

use std::path::Path;
use std::sync::Mutex;

use rusqlite::{params, Connection, OptionalExtension};

use super::{Confidence, Source, UrlSession};

pub const DB_FILE: &str = "url-sessions.sqlite";
const SYNC_BATCH: usize = 50;

const MIGRATIONS: &[(&str, &str)] = &[(
    "0001_create_url_sessions",
    "CREATE TABLE url_sessions (
       id TEXT PRIMARY KEY,
       url TEXT NOT NULL,
       host TEXT NOT NULL,
       path TEXT,
       title TEXT,
       browser TEXT NOT NULL,
       is_private INTEGER,
       device_id TEXT NOT NULL,
       started_at INTEGER NOT NULL,
       ended_at INTEGER,
       active_ms INTEGER NOT NULL,
       tz_offset_min INTEGER NOT NULL,
       source TEXT NOT NULL,
       confidence TEXT NOT NULL,
       synced_at INTEGER
     );
     CREATE INDEX idx_url_sessions_pending_sync ON url_sessions(ended_at, synced_at);",
), (
    // Whose browsing this is. The backend files a session under whichever
    // device uploads it (it ignores the payload's deviceId), so an unsynced
    // session must never go up under another person's sign-in. Nullable:
    // rows written before this (or by the Electron agent) have none.
    "0002_add_url_sessions_owner", // Electron's id: one database, one ledger
    "ALTER TABLE url_sessions ADD COLUMN owner TEXT;",
)];

pub struct UrlStore {
    db: Mutex<Connection>,
}

fn wire<T: serde::Serialize>(value: &T) -> String {
    serde_json::to_value(value).ok().and_then(|v| v.as_str().map(str::to_owned)).unwrap_or_default()
}

fn from_wire<T: serde::de::DeserializeOwned>(s: String) -> rusqlite::Result<T> {
    serde_json::from_value(serde_json::Value::String(s))
        .map_err(|e| rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(e)))
}

impl UrlStore {
    /// A corrupt file is deleted and started afresh; any other failure is
    /// returned, and the file left alone.
    pub fn open(path: &Path) -> rusqlite::Result<Self> {
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        crate::sqlite_file::open_recovering(path, &[], |path| Self::init(Connection::open(path)?))
    }

    pub fn in_memory() -> rusqlite::Result<Self> {
        Self::init(Connection::open_in_memory()?)
    }

    fn init(mut db: Connection) -> rusqlite::Result<Self> {
        db.pragma_update(None, "journal_mode", "WAL")?;
        db.execute_batch("CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL);")?;
        for (id, sql) in MIGRATIONS {
            let applied: bool = db.query_row("SELECT 1 FROM schema_migrations WHERE id = ?1", [id], |_| Ok(true)).optional()?.is_some();
            if applied {
                continue;
            }
            let tx = db.transaction()?;
            tx.execute_batch(sql)?;
            tx.execute("INSERT INTO schema_migrations (id, applied_at) VALUES (?1, ?2)", params![id, chrono::Utc::now().timestamp_millis()])?;
            tx.commit()?;
        }
        Ok(Self { db: Mutex::new(db) })
    }

    fn conn(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.db.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Inserts or updates a session; any update makes it unsynced again.
    /// Refuses a private session that still carries a URL: the engine must
    /// have stripped it, and storing it anyway is the one unforgivable leak.
    pub fn upsert(&self, s: &UrlSession) -> Result<(), String> {
        self.upsert_owned(s, None)
    }

    /// As `upsert`, recording whose session it is (the account's email).
    pub fn upsert_owned(&self, s: &UrlSession, owner: Option<&str>) -> Result<(), String> {
        if s.private == Some(true) && (!s.url.is_empty() || !s.host.is_empty()) {
            return Err(format!("refusing to store private session {} with a url/host", s.id));
        }
        self.conn()
            .execute(
                "INSERT INTO url_sessions
                   (id, url, host, path, title, browser, is_private, device_id,
                    started_at, ended_at, active_ms, tz_offset_min, source, confidence, synced_at, owner)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, NULL, ?15)
                 ON CONFLICT(id) DO UPDATE SET
                   url = excluded.url, host = excluded.host, path = excluded.path, title = excluded.title,
                   browser = excluded.browser, is_private = excluded.is_private, device_id = excluded.device_id,
                   started_at = excluded.started_at, ended_at = excluded.ended_at, active_ms = excluded.active_ms,
                   tz_offset_min = excluded.tz_offset_min, source = excluded.source,
                   confidence = excluded.confidence, synced_at = NULL, owner = excluded.owner",
                params![
                    s.id, s.url, s.host, s.path, s.title, s.browser, s.private.map(i64::from), s.device_id,
                    s.started_at, s.ended_at, s.active_ms, s.tz_offset_min, wire(&s.source), wire(&s.confidence), owner
                ],
            )
            .map(|_| ())
            .map_err(|e| e.to_string())
    }

    /// Ended (or checkpointed) and not yet synced.
    pub fn count_pending(&self) -> usize {
        self.conn()
            .query_row("SELECT COUNT(*) FROM url_sessions WHERE ended_at IS NOT NULL AND synced_at IS NULL", [], |r| r.get::<_, i64>(0))
            .unwrap_or(0) as usize
    }

    pub fn pending(&self, limit: usize) -> Vec<UrlSession> {
        let conn = self.conn();
        let Ok(mut st) = conn.prepare(
            "SELECT id, url, host, path, title, browser, is_private, device_id, started_at, ended_at,
                    active_ms, tz_offset_min, source, confidence
             FROM url_sessions WHERE ended_at IS NOT NULL AND synced_at IS NULL ORDER BY ended_at ASC LIMIT ?1",
        ) else {
            return Vec::new();
        };
        st.query_map([limit as i64], |r| {
            Ok(UrlSession {
                id: r.get(0)?,
                url: r.get(1)?,
                host: r.get(2)?,
                path: r.get(3)?,
                title: r.get(4)?,
                browser: r.get(5)?,
                private: r.get::<_, Option<i64>>(6)?.map(|v| v == 1),
                device_id: r.get(7)?,
                started_at: r.get(8)?,
                ended_at: r.get(9)?,
                active_ms: r.get::<_, f64>(10)?.round() as i64,
                tz_offset_min: r.get(11)?,
                source: from_wire::<Source>(r.get(12)?)?,
                confidence: from_wire::<Confidence>(r.get(13)?)?,
            })
        })
        .map(|rows| rows.filter_map(Result::ok).collect())
        .unwrap_or_default()
    }

    /// Whether every one was marked: a full disk can refuse.
    pub fn mark_synced(&self, ids: &[String], at_ms: i64) -> bool {
        let conn = self.conn();
        let mut all = true;
        for id in ids {
            if let Err(e) = conn.execute("UPDATE url_sessions SET synced_at = ?1 WHERE id = ?2", params![at_ms, id]) {
                eprintln!("url sync: could not mark a session sent: {e}");
                all = false;
            }
        }
        all
    }

    /// Everything, on sign-out: none of it is this machine's to keep.
    /// Returns how many unsent sessions went with it.
    pub fn clear(&self) -> usize {
        let unsent = self.count_unsent();
        let _ = self.conn().execute("DELETE FROM url_sessions", []);
        unsent
    }

    fn count_unsent(&self) -> usize {
        self.conn()
            .query_row("SELECT COUNT(*) FROM url_sessions WHERE synced_at IS NULL", [], |r| r.get::<_, i64>(0))
            .unwrap_or(0) as usize
    }

    /// Deletes every session that isn't `owner`'s, sent or not: nobody
    /// else's browsing stays on the machine (Electron's
    /// `discardOtherOwners`), and what's unsent can never be uploaded
    /// safely. Untagged rows count as `owner`'s only when they're from
    /// this same device (written before owners were recorded).
    pub fn drop_foreign(&self, owner: &str, device_id: &str) -> usize {
        self.conn()
            .execute(
                "DELETE FROM url_sessions WHERE NOT (owner IS ?1 OR (owner IS NULL AND device_id IS ?2))",
                params![owner, device_id],
            )
            .unwrap_or(0)
    }

}

/// The store at `data_dir`, if there is one: capture may be off, with no
/// store open to ask.
fn existing(data_dir: &Path) -> Option<UrlStore> {
    let path = data_dir.join(DB_FILE);
    path.exists().then(|| UrlStore::open(&path).ok()).flatten()
}

/// As someone signs in: anybody else's sessions go, whether or not this
/// person's organisation records websites.
pub fn forget_other_owners_at(data_dir: &Path, owner: &str, device_id: &str) -> usize {
    existing(data_dir).map_or(0, |store| store.drop_foreign(owner, device_id))
}

/// As someone signs out, here or by the server revoking the session:
/// every session goes, sent or not. Returns how many unsent ones went.
pub fn forget_all_at(data_dir: &Path) -> usize {
    existing(data_dir).map_or(0, |store| store.clear())
}

/// What one upload attempt said.
#[derive(Debug, Clone, PartialEq)]
pub enum SyncAttempt {
    Acked(Vec<String>),
    Failed { status: Option<u16> },
}

/// A backend older than "URL unknown" rejects the whole batch with a 400.
/// Retry once without the unknown sessions and ack those anyway — they
/// can't ever be accepted there, and must not block every other session.
pub fn sync_with_older_backend_fallback(batch: &[UrlSession], mut send: impl FnMut(&[UrlSession]) -> SyncAttempt) -> SyncAttempt {
    let first = send(batch);
    if !matches!(first, SyncAttempt::Failed { status: Some(400) }) {
        return first;
    }
    let unknown: Vec<String> = batch.iter().filter(|s| s.confidence == Confidence::Unknown).map(|s| s.id.clone()).collect();
    if unknown.is_empty() {
        return first;
    }
    let known: Vec<UrlSession> = batch.iter().filter(|s| s.confidence != Confidence::Unknown).cloned().collect();
    if known.is_empty() {
        return SyncAttempt::Acked(unknown);
    }
    match send(&known) {
        SyncAttempt::Acked(mut acked) => {
            acked.extend(unknown);
            SyncAttempt::Acked(acked)
        }
        failed => failed,
    }
}

/// One sync pass: a batch of pending sessions up, the acked ones marked.
/// Titles are left out when the org has window titles off, as they promise.
pub fn sync_once(store: &UrlStore, owner: &str, device_id: &str, keep_titles: bool, mut send: impl FnMut(&[UrlSession]) -> SyncAttempt) -> SyncAttempt {
    let dropped = store.drop_foreign(owner, device_id);
    if dropped > 0 {
        eprintln!("url sync: dropped {dropped} unsynced session(s) recorded under another account");
    }
    let mut batch = store.pending(SYNC_BATCH);
    if batch.is_empty() {
        return SyncAttempt::Acked(Vec::new());
    }
    if !keep_titles {
        for s in &mut batch {
            s.title = None;
        }
    }
    let result = sync_with_older_backend_fallback(&batch, &mut send);
    if let SyncAttempt::Acked(ids) = &result {
        // Sent but still unsynced on disk: a caller looping until nothing
        // is pending would send the same batch again and again.
        if !store.mark_synced(ids, chrono::Utc::now().timestamp_millis()) {
            return SyncAttempt::Failed { status: None };
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deletes_a_corrupt_file_and_starts_empty_instead_of_failing_every_launch() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(DB_FILE);
        std::fs::write(&path, vec![0x5a; 4096]).unwrap();
        let store = UrlStore::open(&path).expect("started afresh");
        assert_eq!(store.count_pending(), 0);
    }

    #[test]
    fn leaves_the_path_alone_when_the_failure_says_nothing_about_the_file() {
        let dir = tempfile::tempdir().unwrap();
        // A directory where the file should be: not corrupt, just unusable.
        let path = dir.path().join(DB_FILE);
        std::fs::create_dir_all(&path).unwrap();
        assert!(UrlStore::open(&path).is_err());
        assert!(path.is_dir(), "not deleted");
    }

    fn session(id: &str, ended: Option<i64>) -> UrlSession {
        UrlSession {
            id: id.into(),
            url: "https://example.com/a".into(),
            host: "example.com".into(),
            path: Some("/a".into()),
            title: Some("A".into()),
            browser: "chrome".into(),
            private: Some(false),
            device_id: "d".into(),
            started_at: 1_000,
            ended_at: ended,
            active_ms: 2_000,
            tz_offset_min: 180,
            source: Source::Atspi,
            confidence: Confidence::Displayed,
        }
    }

    #[test]
    fn signing_in_drops_everyone_elses_sessions_and_signing_out_drops_them_all() {
        let dir = tempfile::tempdir().unwrap();
        let store = UrlStore::open(&dir.path().join(DB_FILE)).unwrap();
        store.upsert_owned(&session("ada-sent", Some(2)), Some("ada")).unwrap();
        store.upsert_owned(&session("ada-unsent", Some(2)), Some("ada")).unwrap();
        store.upsert_owned(&session("bob-sent", Some(2)), Some("bob")).unwrap();
        store.upsert_owned(&session("bob-unsent", Some(2)), Some("bob")).unwrap();
        store.upsert(&session("untagged", Some(2))).unwrap(); // device "d", before owners
        store.mark_synced(&["ada-sent".into(), "bob-sent".into()], 5);
        let ids = |s: &UrlStore| {
            let mut ids: Vec<String> = s.conn().prepare("SELECT id FROM url_sessions").unwrap()
                .query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect();
            ids.sort();
            ids
        };
        assert_eq!(forget_other_owners_at(dir.path(), "ada", "d"), 2);
        assert_eq!(ids(&store), ["ada-sent", "ada-unsent", "untagged"]);
        assert_eq!(forget_all_at(dir.path()), 2, "the unsent ones are counted");
        assert!(ids(&store).is_empty());
        let empty = tempfile::tempdir().unwrap();
        assert_eq!(forget_other_owners_at(empty.path(), "ada", "d"), 0);
        assert!(!empty.path().join(DB_FILE).exists(), "no store is made just to be emptied");
    }

    #[test]
    fn only_ended_unsynced_sessions_are_pending_and_an_update_unsyncs() {
        let store = UrlStore::in_memory().unwrap();
        store.upsert(&session("open", None)).unwrap();
        store.upsert(&session("done", Some(5_000))).unwrap();
        assert_eq!(store.pending(10).iter().map(|s| s.id.as_str()).collect::<Vec<_>>(), vec!["done"]);
        assert_eq!(store.pending(10)[0], session("done", Some(5_000)), "round-trips exactly");
        store.mark_synced(&["done".into()], 9);
        assert_eq!(store.count_pending(), 0);
        // A later checkpoint of the same session must go up again.
        store.upsert(&UrlSession { active_ms: 9_000, ..session("done", Some(8_000)) }).unwrap();
        assert_eq!(store.count_pending(), 1);
    }

    #[test]
    fn refuses_a_private_session_that_still_has_a_url() {
        let store = UrlStore::in_memory().unwrap();
        assert!(store.upsert(&UrlSession { private: Some(true), ..session("p", Some(2)) }).is_err());
        let stripped = UrlSession { private: Some(true), url: String::new(), host: String::new(), path: None, ..session("p", Some(2)) };
        assert!(store.upsert(&stripped).is_ok());
    }

    #[test]
    fn opens_the_same_database_again_without_rerunning_migrations() {
        let dir = tempfile::tempdir().unwrap();
        UrlStore::open(&dir.path().join(DB_FILE)).unwrap().upsert(&session("x", Some(2))).unwrap();
        assert_eq!(UrlStore::open(&dir.path().join(DB_FILE)).unwrap().count_pending(), 1);
    }

    #[test]
    fn titles_are_left_out_when_window_titles_are_off() {
        let store = UrlStore::in_memory().unwrap();
        store.upsert(&session("a", Some(2))).unwrap();
        let mut seen = Vec::new();
        sync_once(&store, "o", "d", false, |batch| {
            seen = batch.to_vec();
            SyncAttempt::Acked(vec!["a".into()])
        });
        assert_eq!(seen[0].title, None);
        assert_eq!(store.count_pending(), 0);
    }

    #[test]
    fn never_syncs_another_accounts_sessions_and_keeps_its_own_across_re_pairing() {
        let store = UrlStore::in_memory().unwrap();
        store.upsert_owned(&session("ada-1", Some(2)), Some("ada@x")).unwrap();
        store.upsert_owned(&session("bob-1", Some(2)), Some("bob@x")).unwrap();
        // Written before owners were recorded, on this device and another.
        store.upsert(&UrlSession { device_id: "this".into(), ..session("old-here", Some(2)) }).unwrap();
        store.upsert(&UrlSession { device_id: "elsewhere".into(), ..session("old-there", Some(2)) }).unwrap();
        let mut sent = Vec::new();
        sync_once(&store, "ada@x", "this", true, |batch| {
            sent = batch.iter().map(|s| s.id.clone()).collect();
            SyncAttempt::Acked(sent.clone())
        });
        sent.sort();
        assert_eq!(sent, vec!["ada-1", "old-here"]);
        assert_eq!(store.count_pending(), 0, "bob's and the other device's are gone, not waiting");
    }

    #[test]
    fn an_older_backend_rejecting_unknown_sessions_still_takes_the_rest() {
        let unknown = UrlSession { confidence: Confidence::Unknown, url: String::new(), host: String::new(), ..session("u", Some(2)) };
        let batch = vec![session("k", Some(2)), unknown];
        let mut calls = 0;
        let result = sync_with_older_backend_fallback(&batch, |b| {
            calls += 1;
            if b.iter().any(|s| s.confidence == Confidence::Unknown) {
                SyncAttempt::Failed { status: Some(400) }
            } else {
                SyncAttempt::Acked(b.iter().map(|s| s.id.clone()).collect())
            }
        });
        assert_eq!(result, SyncAttempt::Acked(vec!["k".into(), "u".into()]));
        assert_eq!(calls, 2);
        // Anything other than a 400 is not retried.
        let r = sync_with_older_backend_fallback(&batch, |_| SyncAttempt::Failed { status: None });
        assert_eq!(r, SyncAttempt::Failed { status: None });
    }
}
