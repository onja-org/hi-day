//! The capture upload queue — the counterpart of `offline-queue.ts` and
//! `offline-queue-store.ts`, same SQLite table (`offline-queue.db`).
//!
//! Every capture is written here before any network request, then drained
//! in batches on a jittered tick. A dropped connection just leaves data
//! queued; a failed batch retries with capped, fully-jittered backoff so a
//! fleet that failed together doesn't retry in lockstep. One queue serves
//! every kind (app events, screenshots, …), each with its own sender.
//!
//! Delivery is at-least-once: a batch accepted but not acknowledged (a
//! crash in that window) is sent again. The ingest endpoints have no
//! idempotency key, same trade-off as the Electron agent.
//!
//! Real SQLite (rusqlite, bundled) rather than Electron's sql.js: rows are
//! journaled incrementally instead of rewriting the whole file on every
//! change. Blobs still live in files beside it (`<db>.blobs/<id>`), as in
//! Electron, so the database stays small.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use chrono::{DateTime, Utc};
use rusqlite::{params, Connection, OptionalExtension};

pub const DEFAULT_FLUSH_INTERVAL: Duration = Duration::from_secs(60);
const BASE_RETRY_DELAY_MS: i64 = 30_000;
const MAX_RETRY_DELAY_MS: i64 = 30 * 60_000;
/// Safety valve against unbounded disk growth during a long offline
/// stretch; the oldest rows go first.
pub const DEFAULT_MAX_QUEUED_PER_KIND: usize = 20_000;
const TICK_JITTER_RATIO: f64 = 0.2;

#[derive(Debug, Clone, PartialEq)]
pub struct QueuedItem {
    pub id: i64,
    pub payload: serde_json::Value,
    pub blob: Option<Vec<u8>>,
    pub attempts: u32,
}

/// What did the backend say about a batch?
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum SendOutcome {
    /// Durably accepted: remove the rows.
    Accepted,
    /// Permanently refused (a 403, say): retrying would fail forever, drop them.
    Discard,
    /// Network down, no session, 5xx: keep them and back off.
    Retry,
}

pub trait QueueSender: Send + Sync {
    /// Discriminates this sender's rows: "app-event", "screenshot", …
    fn kind(&self) -> &'static str;
    fn max_batch_size(&self) -> usize;
    fn max_queued(&self) -> usize {
        DEFAULT_MAX_QUEUED_PER_KIND
    }
    fn send(&self, items: &[QueuedItem]) -> SendOutcome;
}

fn iso(at: DateTime<Utc>) -> String {
    at.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

/// Full jitter: anywhere between the base delay and the capped exponential
/// ceiling for this attempt.
pub fn retry_delay_ms(attempts: u32, random: f64) -> i64 {
    let exponent = attempts.saturating_sub(1).min(20);
    let ceiling = (BASE_RETRY_DELAY_MS * (1i64 << exponent)).min(MAX_RETRY_DELAY_MS);
    BASE_RETRY_DELAY_MS + (random * (ceiling - BASE_RETRY_DELAY_MS) as f64).round() as i64
}

/// The tick interval ± 20%, so devices don't all flush on the same beat.
pub fn jittered(interval: Duration, random: f64) -> Duration {
    let base = interval.as_millis() as f64;
    Duration::from_millis((base + (random * 2.0 - 1.0) * base * TICK_JITTER_RATIO).max(0.0) as u64)
}

pub fn random_unit() -> f64 {
    rand::random::<f64>()
}

pub struct QueueStore {
    db: Mutex<Connection>,
    blobs_dir: Option<PathBuf>,
    memory_blobs: Mutex<HashMap<i64, Vec<u8>>>,
}

impl QueueStore {
    /// A file that isn't a database is started afresh (its images go with
    /// it), rather than leave the queue in memory at every launch.
    pub fn open(db_path: &Path) -> rusqlite::Result<Self> {
        if let Some(dir) = db_path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let blobs_dir = PathBuf::from(format!("{}.blobs", db_path.display()));
        crate::sqlite_file::open_recovering(db_path, std::slice::from_ref(&blobs_dir), |path| {
            let _ = std::fs::create_dir_all(&blobs_dir);
            Self::init(Connection::open(path)?, Some(blobs_dir.clone()))
        })
    }

    pub fn in_memory() -> rusqlite::Result<Self> {
        Self::init(Connection::open_in_memory()?, None)
    }

    fn init(db: Connection, blobs_dir: Option<PathBuf>) -> rusqlite::Result<Self> {
        db.execute_batch(
            "PRAGMA journal_mode = WAL;
             CREATE TABLE IF NOT EXISTS queued_items (
               id INTEGER PRIMARY KEY AUTOINCREMENT,
               kind TEXT NOT NULL,
               payload TEXT NOT NULL,
               hasBlob INTEGER NOT NULL DEFAULT 0,
               attempts INTEGER NOT NULL DEFAULT 0,
               createdAt TEXT NOT NULL,
               nextAttemptAt TEXT NOT NULL
             );
             CREATE INDEX IF NOT EXISTS idx_queued_items_kind_next
               ON queued_items (kind, nextAttemptAt, id);",
        )?;
        Ok(Self { db: Mutex::new(db), blobs_dir, memory_blobs: Mutex::new(HashMap::new()) })
    }

    fn conn(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.db.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn write_blob(&self, id: i64, blob: &[u8]) {
        match &self.blobs_dir {
            Some(dir) => {
                if let Err(e) = crate::write_atomic(&dir.join(id.to_string()), blob) {
                    eprintln!("could not write queued blob {id}: {e}");
                }
            }
            None => {
                self.memory_blobs.lock().unwrap_or_else(|e| e.into_inner()).insert(id, blob.to_vec());
            }
        }
    }

    fn read_blob(&self, id: i64) -> Option<Vec<u8>> {
        match &self.blobs_dir {
            Some(dir) => std::fs::read(dir.join(id.to_string())).ok(),
            None => self.memory_blobs.lock().unwrap_or_else(|e| e.into_inner()).get(&id).cloned(),
        }
    }

    fn delete_blob(&self, id: i64) {
        match &self.blobs_dir {
            Some(dir) => {
                let _ = std::fs::remove_file(dir.join(id.to_string()));
            }
            None => {
                self.memory_blobs.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
            }
        }
    }

    /// Inserts one item, eligible now, then trims `kind` to `max_queued`
    /// by dropping its oldest rows — favouring recent data over old.
    pub fn enqueue(&self, kind: &str, payload: &serde_json::Value, blob: Option<&[u8]>, now: DateTime<Utc>, max_queued: usize) {
        let now = iso(now);
        let (id, overflow) = {
            let db = self.conn();
            if let Err(e) = db.execute(
                "INSERT INTO queued_items (kind, payload, hasBlob, attempts, createdAt, nextAttemptAt)
                 VALUES (?1, ?2, ?3, 0, ?4, ?4)",
                params![kind, payload.to_string(), blob.is_some() as i64, now],
            ) {
                eprintln!("could not queue a {kind}: {e}");
                return;
            }
            let id = db.last_insert_rowid();
            let overflow: Vec<i64> = db
                .prepare("SELECT id FROM queued_items WHERE kind = ?1 ORDER BY id DESC LIMIT -1 OFFSET ?2")
                .and_then(|mut st| st.query_map(params![kind, max_queued as i64], |r| r.get(0))?.collect())
                .unwrap_or_default();
            (id, overflow)
        };
        if let Some(blob) = blob {
            self.write_blob(id, blob);
        }
        if !overflow.is_empty() {
            self.remove(&overflow);
        }
    }

    /// Up to `limit` rows of `kind` due by `now`, oldest first.
    pub fn take_batch(&self, kind: &str, limit: usize, now: DateTime<Utc>) -> Vec<QueuedItem> {
        let rows: Vec<(i64, String, bool, u32)> = self
            .conn()
            .prepare(
                "SELECT id, payload, hasBlob, attempts FROM queued_items
                 WHERE kind = ?1 AND nextAttemptAt <= ?2 ORDER BY nextAttemptAt, id LIMIT ?3",
            )
            .and_then(|mut st| {
                st.query_map(params![kind, iso(now), limit as i64], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get::<_, i64>(2)? != 0, r.get(3)?))
                })?
                .collect()
            })
            .unwrap_or_default();
        rows.into_iter()
            .map(|(id, payload, has_blob, attempts)| QueuedItem {
                id,
                payload: serde_json::from_str(&payload).unwrap_or(serde_json::Value::Null),
                blob: if has_blob { self.read_blob(id) } else { None },
                attempts,
            })
            .collect()
    }

    /// Whether every row went: a full or read-only disk can refuse.
    pub fn remove(&self, ids: &[i64]) -> bool {
        let mut removed = Vec::with_capacity(ids.len());
        {
            let db = self.conn();
            for id in ids {
                match db.execute("DELETE FROM queued_items WHERE id = ?1", params![id]) {
                    Ok(_) => removed.push(*id),
                    Err(e) => eprintln!("could not remove queued item {id}: {e}"),
                }
            }
        }
        // A row that stayed keeps its image, or it would go up without one.
        for id in &removed {
            self.delete_blob(*id);
        }
        removed.len() == ids.len()
    }

    pub fn schedule_retry(&self, retries: &[(i64, DateTime<Utc>)]) {
        let db = self.conn();
        for (id, at) in retries {
            let _ = db.execute(
                "UPDATE queued_items SET attempts = attempts + 1, nextAttemptAt = ?2 WHERE id = ?1",
                params![id, iso(*at)],
            );
        }
    }

    pub fn count(&self, kind: &str) -> usize {
        self.conn()
            .query_row("SELECT COUNT(*) FROM queued_items WHERE kind = ?1", params![kind], |r| r.get::<_, i64>(0))
            .optional()
            .ok()
            .flatten()
            .unwrap_or(0) as usize
    }

    /// Every row, whatever its kind.
    pub fn count_all(&self) -> usize {
        self.conn().query_row("SELECT COUNT(*) FROM queued_items", [], |r| r.get::<_, i64>(0)).unwrap_or(0) as usize
    }

    /// Everything, on sign-out: none of it is this machine's to keep.
    pub fn clear(&self) {
        let ids: Vec<i64> = self
            .conn()
            .prepare("SELECT id FROM queued_items")
            .and_then(|mut st| st.query_map([], |r| r.get(0))?.collect())
            .unwrap_or_default();
        self.remove(&ids);
    }
}

pub struct OfflineQueue {
    store: QueueStore,
    senders: Mutex<Vec<std::sync::Arc<dyn QueueSender>>>,
    /// One drain at a time: two overlapping drains of a kind would each
    /// take the same rows before the other removed them.
    draining: Mutex<()>,
    /// Set by `discard_all`: the session is over, and a capture thread
    /// finishing its last pass mustn't leave a row behind.
    closed: std::sync::atomic::AtomicBool,
}

impl OfflineQueue {
    pub fn new(store: QueueStore) -> Self {
        Self { store, senders: Mutex::new(Vec::new()), draining: Mutex::new(()), closed: Default::default() }
    }

    pub fn register(&self, sender: std::sync::Arc<dyn QueueSender>) {
        self.senders.lock().unwrap_or_else(|e| e.into_inner()).push(sender);
    }

    fn sender(&self, kind: &str) -> Option<std::sync::Arc<dyn QueueSender>> {
        self.senders.lock().unwrap_or_else(|e| e.into_inner()).iter().find(|s| s.kind() == kind).cloned()
    }

    /// The durability step every capture calls before any request.
    pub fn enqueue(&self, kind: &str, payload: &serde_json::Value, blob: Option<&[u8]>) {
        if self.closed.load(std::sync::atomic::Ordering::SeqCst) {
            return;
        }
        let max = self.sender(kind).map(|s| s.max_queued()).unwrap_or(DEFAULT_MAX_QUEUED_PER_KIND);
        self.store.enqueue(kind, payload, blob, Utc::now(), max);
    }

    pub fn pending_of(&self, kind: &str) -> usize {
        self.store.count(kind)
    }

    pub fn pending_count(&self) -> usize {
        let kinds: Vec<_> = self.senders.lock().unwrap_or_else(|e| e.into_inner()).iter().map(|s| s.kind()).collect();
        kinds.into_iter().map(|k| self.store.count(k)).sum()
    }

    pub fn flush_all(&self) {
        let senders = self.senders.lock().unwrap_or_else(|e| e.into_inner()).clone();
        for sender in senders {
            self.drain(sender.as_ref(), Utc::now(), Utc::now, random_unit);
        }
    }

    /// Sends everything queued now, backoff or not — for sign-out, where
    /// someone is waiting on the answer. Still stops at the first failure.
    pub fn flush_all_now(&self) {
        let senders = self.senders.lock().unwrap_or_else(|e| e.into_inner()).clone();
        // Everything counts as due — but a failure still backs off from the
        // real now, or it would be scheduled a year out and never sent.
        let everything = Utc::now() + chrono::Duration::days(365);
        for sender in senders {
            self.drain(sender.as_ref(), everything, Utc::now, random_unit);
        }
    }

    pub fn flush_kind(&self, kind: &str) {
        if let Some(sender) = self.sender(kind) {
            self.drain(sender.as_ref(), Utc::now(), Utc::now, random_unit);
        }
    }

    /// Drains batches due by `due_by` until one fails (its own backoff,
    /// counted from `now`, decides when to try again) or none are left.
    fn drain(&self, sender: &dyn QueueSender, due_by: DateTime<Utc>, now: impl Fn() -> DateTime<Utc>, random: impl Fn() -> f64) {
        let _guard = self.draining.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            let batch = self.store.take_batch(sender.kind(), sender.max_batch_size(), due_by);
            if batch.is_empty() {
                return;
            }
            let ids: Vec<i64> = batch.iter().map(|i| i.id).collect();
            let removed = match sender.send(&batch) {
                SendOutcome::Accepted => self.store.remove(&ids),
                SendOutcome::Discard => {
                    eprintln!("{}: batch of {} refused for good, discarding", sender.kind(), ids.len());
                    self.store.remove(&ids)
                }
                SendOutcome::Retry => {
                    let retries: Vec<_> = batch
                        .iter()
                        .map(|i| (i.id, now() + chrono::Duration::milliseconds(retry_delay_ms(i.attempts + 1, random()))))
                        .collect();
                    self.store.schedule_retry(&retries);
                    return;
                }
            };
            // Sent but still on disk: taking the next batch would take the
            // same one again, and send it again, as fast as the server answers.
            if !removed {
                return;
            }
            if batch.len() < sender.max_batch_size() {
                return;
            }
        }
    }

    pub fn clear(&self) {
        self.store.clear();
    }

    /// The session ended: everything unsent is deleted, and nothing more
    /// is taken. Returns how many went (counts only are ever logged).
    pub fn discard_all(&self) -> usize {
        self.closed.store(true, std::sync::atomic::Ordering::SeqCst);
        let _drain = self.draining.lock().unwrap_or_else(|e| e.into_inner());
        let n = self.store.count_all();
        self.store.clear();
        n
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    #[test]
    fn an_ended_session_deletes_everything_and_takes_nothing_more() {
        let queue = OfflineQueue::new(QueueStore::in_memory().unwrap());
        queue.enqueue("app-event", &serde_json::json!({ "appName": "A" }), None);
        queue.enqueue("screenshot", &serde_json::json!({}), Some(&[1, 2, 3]));
        assert_eq!(queue.store.count_all(), 2);
        assert_eq!(queue.discard_all(), 2);
        assert_eq!(queue.store.count_all(), 0);
        // A capture thread finishing its last pass after the sign-out.
        queue.enqueue("app-event", &serde_json::json!({ "appName": "A" }), None);
        assert_eq!(queue.store.count_all(), 0);
    }

    struct Fake {
        outcome: Mutex<Vec<SendOutcome>>,
        sent: Mutex<Vec<Vec<i64>>>,
        batch: usize,
        calls: AtomicUsize,
    }
    impl Fake {
        fn new(batch: usize, outcomes: Vec<SendOutcome>) -> Arc<Self> {
            Arc::new(Self { outcome: Mutex::new(outcomes), sent: Mutex::default(), batch, calls: AtomicUsize::new(0) })
        }
    }
    impl QueueSender for Fake {
        fn kind(&self) -> &'static str {
            "app-event"
        }
        fn max_batch_size(&self) -> usize {
            self.batch
        }
        fn max_queued(&self) -> usize {
            5
        }
        fn send(&self, items: &[QueuedItem]) -> SendOutcome {
            self.calls.fetch_add(1, Ordering::SeqCst);
            self.sent.lock().unwrap().push(items.iter().map(|i| i.id).collect());
            let mut o = self.outcome.lock().unwrap();
            if o.is_empty() { SendOutcome::Accepted } else { o.remove(0) }
        }
    }

    fn queue_with(fake: Arc<Fake>) -> OfflineQueue {
        let q = OfflineQueue::new(QueueStore::in_memory().unwrap());
        q.register(fake);
        q
    }

    #[test]
    fn drains_full_batches_until_empty() {
        let fake = Fake::new(2, vec![]);
        let q = queue_with(fake.clone());
        for i in 0..5 {
            q.enqueue("app-event", &serde_json::json!({ "n": i }), None);
        }
        q.flush_all();
        assert_eq!(*fake.sent.lock().unwrap(), vec![vec![1, 2], vec![3, 4], vec![5]]);
        assert_eq!(q.pending_count(), 0);
    }

    #[test]
    fn stops_draining_when_the_disk_will_not_let_a_sent_batch_go() {
        let fake = Fake::new(2, vec![]);
        let q = queue_with(fake.clone());
        for i in 0..4 {
            q.enqueue("app-event", &serde_json::json!({ "n": i }), None);
        }
        q.store
            .conn()
            .execute_batch("CREATE TRIGGER refuse BEFORE DELETE ON queued_items BEGIN SELECT RAISE(ABORT, 'disk full'); END;")
            .unwrap();
        q.flush_all();
        assert_eq!(fake.calls.load(Ordering::SeqCst), 1, "the same batch isn't sent over and over");
        assert_eq!(q.pending_count(), 4);
    }

    #[test]
    fn starts_afresh_over_a_file_that_is_not_a_database_and_drops_its_images() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("queue.db");
        std::fs::write(&path, b"this is not sqlite, just bytes that happen to be here").unwrap();
        let blobs = dir.path().join("queue.db.blobs");
        std::fs::create_dir_all(&blobs).unwrap();
        std::fs::write(blobs.join("7"), b"jpeg").unwrap();
        let store = QueueStore::open(&path).expect("opened afresh");
        assert_eq!(store.count("app-event"), 0);
        assert!(!blobs.join("7").exists());
        drop(store);
        // And it really is a database now.
        assert!(QueueStore::open(&path).is_ok());
    }

    #[test]
    fn a_failed_batch_backs_off_and_stops_the_drain() {
        let fake = Fake::new(2, vec![SendOutcome::Retry]);
        let q = queue_with(fake.clone());
        for i in 0..4 {
            q.enqueue("app-event", &serde_json::json!({ "n": i }), None);
        }
        q.flush_all();
        assert_eq!(fake.calls.load(Ordering::SeqCst), 1, "no hammering after a failure");
        assert_eq!(q.pending_count(), 4);
        // The two that failed aren't due yet; the next two are.
        let due = q.store.take_batch("app-event", 10, Utc::now());
        assert_eq!(due.iter().map(|i| i.id).collect::<Vec<_>>(), vec![3, 4]);
        let later = q.store.take_batch("app-event", 10, Utc::now() + chrono::Duration::minutes(31));
        assert_eq!(later.iter().find(|i| i.id == 1).unwrap().attempts, 1);
    }

    #[test]
    fn sending_now_ignores_backoff_but_a_failure_still_backs_off_from_now() {
        let fake = Fake::new(10, vec![SendOutcome::Retry, SendOutcome::Retry]);
        let q = queue_with(fake.clone());
        q.enqueue("app-event", &serde_json::json!({}), None);
        q.flush_all(); // fails: backed off ~30s
        q.flush_all_now(); // not due yet, sent anyway; fails again
        assert_eq!(fake.calls.load(Ordering::SeqCst), 2);
        // Due again within the backoff cap, not a year from now.
        let soon = q.store.take_batch("app-event", 10, Utc::now() + chrono::Duration::minutes(31));
        assert_eq!(soon.len(), 1, "a send-now failure must not push the retry out by a year");
    }

    #[test]
    fn a_permanent_refusal_is_discarded() {
        let fake = Fake::new(10, vec![SendOutcome::Discard]);
        let q = queue_with(fake);
        q.enqueue("app-event", &serde_json::json!({}), None);
        q.flush_all();
        assert_eq!(q.pending_count(), 0);
    }

    #[test]
    fn the_cap_drops_the_oldest() {
        let fake = Fake::new(100, vec![]);
        let q = queue_with(fake.clone());
        for i in 0..8 {
            q.enqueue("app-event", &serde_json::json!({ "n": i }), None);
        }
        assert_eq!(q.pending_count(), 5);
        q.flush_all();
        assert_eq!(*fake.sent.lock().unwrap(), vec![vec![4, 5, 6, 7, 8]]);
    }

    #[test]
    fn blobs_live_beside_the_database_and_go_with_their_row() {
        let dir = tempfile::tempdir().unwrap();
        let store = QueueStore::open(&dir.path().join("offline-queue.db")).unwrap();
        store.enqueue("screenshot", &serde_json::json!({ "w": 1 }), Some(b"png-bytes"), Utc::now(), 10);
        let batch = store.take_batch("screenshot", 10, Utc::now());
        assert_eq!(batch[0].blob.as_deref(), Some(&b"png-bytes"[..]));
        assert!(dir.path().join("offline-queue.db.blobs/1").exists());
        store.remove(&[1]);
        assert!(!dir.path().join("offline-queue.db.blobs/1").exists());
        // Survives a reopen (a restart).
        store.enqueue("screenshot", &serde_json::json!({}), None, Utc::now(), 10);
        drop(store);
        assert_eq!(QueueStore::open(&dir.path().join("offline-queue.db")).unwrap().count("screenshot"), 1);
    }

    #[test]
    fn backoff_stays_between_base_and_cap() {
        assert_eq!(retry_delay_ms(1, 0.0), 30_000);
        assert_eq!(retry_delay_ms(1, 1.0), 30_000);
        assert_eq!(retry_delay_ms(2, 1.0), 60_000);
        assert_eq!(retry_delay_ms(30, 1.0), 30 * 60_000);
        let j = jittered(Duration::from_secs(60), 0.0);
        assert_eq!(j, Duration::from_secs(48));
    }
}
