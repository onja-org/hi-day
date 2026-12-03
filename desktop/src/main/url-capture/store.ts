import { existsSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { runMigrations } from './migrations';
import type { UrlSession } from './session-types';

export interface UrlSessionRow extends UrlSession {
  syncedAt: number | null;
}

interface UrlSessionRawRow {
  id: string;
  url: string;
  host: string;
  path: string | null;
  title: string | null;
  browser: string;
  is_private: number | null;
  device_id: string;
  started_at: number;
  ended_at: number | null;
  active_ms: number;
  tz_offset_min: number;
  source: string;
  confidence: string;
  synced_at: number | null;
}

function toBooleanOrNull(value: number | null): boolean | null {
  return value === null ? null : value === 1;
}

function fromBooleanOrNull(value: boolean | null): number | null {
  return value === null ? null : value ? 1 : 0;
}

function toRow(raw: UrlSessionRawRow): UrlSessionRow {
  return {
    id: raw.id,
    url: raw.url,
    host: raw.host,
    path: raw.path,
    title: raw.title,
    browser: raw.browser,
    private: toBooleanOrNull(raw.is_private),
    deviceId: raw.device_id,
    startedAt: raw.started_at,
    endedAt: raw.ended_at,
    // Also rounded here, not just at emit time: rows persisted before
    // activeMs was rounded still hold fractional values, and they must not
    // keep failing sync forever once the emit-side fix is in.
    activeMs: Math.round(raw.active_ms),
    tzOffsetMin: raw.tz_offset_min,
    source: raw.source as UrlSession['source'],
    confidence: raw.confidence as UrlSession['confidence'],
    syncedAt: raw.synced_at,
  };
}

type Log = (line: string) => void;

const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

/**
 * What SQLite says about a file that is not, or is no longer, a database.
 * node:sqlite reports SQLite's own result code as a number in `errcode`,
 * possibly an extended one (`SQLITE_CORRUPT_INDEX` and the like), whose
 * low byte is the primary code.
 */
function isCorruption(error: unknown): boolean {
  const errcode = (error as { errcode?: unknown } | null)?.errcode;
  if (typeof errcode !== 'number') return false;
  const primary = errcode & 0xff;
  return primary === SQLITE_CORRUPT || primary === SQLITE_NOTADB;
}

function describeError(error: unknown): string {
  const errstr = (error as { errstr?: unknown } | null)?.errstr;
  const message = error instanceof Error ? error.message : String(error);
  return typeof errstr === 'string' && !message.includes(errstr)
    ? `${errstr}: ${message}`
    : message;
}

function openAt(dbPath: string): DatabaseSync {
  // 5s busy timeout: node:sqlite defaults to 0 (fail immediately on a
  // locked database), unlike the better-sqlite3 binding this replaced.
  const db = new DatabaseSync(dbPath, { timeout: 5000 });
  try {
    db.exec('PRAGMA journal_mode = WAL');
    runMigrations(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/**
 * Deletes the database at `dbPath` with its journal files. Never throws:
 * what it reports is how it went. Deleted, never moved aside — these are
 * somebody's browsing history, and a copy nothing cleans up would outlive
 * every sign-out on a shared machine.
 */
export function deleteUrlSessionFiles(dbPath: string, log: Log = console.warn): boolean {
  let deleted = true;
  for (const path of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    try {
      rmSync(path, { force: true });
    } catch (error) {
      deleted = false;
      log(`[url-capture] could not delete ${path} (${describeError(error)})`);
    }
  }
  return deleted;
}

/**
 * The durable local queue for UrlSessions. Every engine output upserts here,
 * not just closed ones, so a reopened session is marked pending again for
 * free — upsert resets synced_at, and getPendingSync's `ended_at IS NOT
 * NULL` filter keeps open sessions out of any sync.
 */
export class UrlSessionStore {
  private readonly db: DatabaseSync;

  /**
   * @param owner Who is logged in (session-owner.ts). Every session
   * written is stamped with it, and only its sessions are offered for
   * sync — another person's never are. Null in tests that don't care.
   */
  constructor(
    dbPath: string,
    private readonly owner: string | null = null,
    log: Log = console.warn,
  ) {
    try {
      this.db = openAt(dbPath);
    } catch (error) {
      // Anything else — no permission, a locked or read-only disk — says
      // nothing about the file, which may hold sessions not yet sent. The
      // caller decides; the file is left alone.
      if (!isCorruption(error)) throw error;
      // A corrupt file threw here on every launch, before the window
      // opened. What it held can never be read, let alone sent.
      log(`[url-capture] ${dbPath} is corrupt (${describeError(error)}); deleting it and starting empty`);
      deleteUrlSessionFiles(dbPath, log);
      this.db = openAt(dbPath);
    }
  }

  /**
   * Deletes every row in the database at `dbPath` — for logout, when URL
   * capture may not be running and so no store is open to ask.
   */
  static discardAllAt(dbPath: string): number {
    if (!existsSync(dbPath)) return 0;
    const store = new UrlSessionStore(dbPath);
    try {
      return Number(store.db.prepare('DELETE FROM url_sessions').run().changes);
    } finally {
      store.close();
    }
  }

  /**
   * `discardAllAt` that never throws, for sign-out — which runs inside the
   * handler for a revoked session, where a throw crashed the app. It is
   * also the privacy delete for a shared machine, so when the database
   * cannot be opened to empty it, the files themselves go. Returns how
   * many sessions were discarded, or null when that could not be counted.
   */
  static forgetAllAt(dbPath: string, log: Log = console.warn): number | null {
    try {
      return UrlSessionStore.discardAllAt(dbPath);
    } catch (error) {
      log(`[url-capture] could not open ${dbPath} to empty it (${describeError(error)}); deleting the file`);
      deleteUrlSessionFiles(dbPath, log);
      return null;
    }
  }

  /**
   * As `forgetAllAt`, for a login: deletes every session not captured by
   * `owner`. Without a working database to ask, the whole file goes — any
   * of it could be somebody else's.
   */
  static forgetOtherOwnersAt(
    dbPath: string,
    owner: string,
    log: Log = console.warn,
  ): number | null {
    try {
      const store = new UrlSessionStore(dbPath, owner, log);
      try {
        return store.discardOtherOwners();
      } finally {
        store.close();
      }
    } catch (error) {
      log(`[url-capture] could not open ${dbPath} to clear other logins' sessions (${describeError(error)}); deleting the file`);
      deleteUrlSessionFiles(dbPath, log);
      return null;
    }
  }

  /**
   * Deletes every session captured by anyone but this store's owner — rows
   * from before owners were recorded included. Called as capture starts
   * for a login, so nobody else's browsing is left on the machine.
   */
  discardOtherOwners(): number {
    if (!this.isOpen) return 0;
    return Number(
      this.db.prepare('DELETE FROM url_sessions WHERE owner IS NOT ?').run(this.owner).changes,
    );
  }

  /**
   * Defence in depth: the engine already strips private sessions, but a
   * regression there must fail loudly rather than persist a real
   * private-window URL. Checks the raw field values, not just the flag.
   */
  private assertPrivacyInvariant(session: UrlSession): void {
    if (session.private === true && (session.url !== '' || session.host !== '')) {
      throw new Error(
        `Refusing to store a private session (id=${session.id}) with a non-empty url/host — ` +
          'session-engine.ts must strip these before a private reading reaches the store.',
      );
    }
  }

  /**
   * Whether the database is still usable. URL capture can be switched off
   * (closing this) while a sync is still awaiting its upload; what lands
   * afterwards is dropped rather than thrown — an unacked session is simply
   * sent again next time, and the server's upsert absorbs the repeat.
   */
  private get isOpen(): boolean {
    return this.db.isOpen;
  }

  upsert(session: UrlSession): void {
    if (!this.isOpen) return;
    this.assertPrivacyInvariant(session);
    this.db
      .prepare(
        `INSERT INTO url_sessions
           (id, url, host, path, title, browser, is_private, device_id,
            started_at, ended_at, active_ms, tz_offset_min, source, confidence, synced_at, owner)
         VALUES (@id, @url, @host, @path, @title, @browser, @is_private, @device_id,
                 @started_at, @ended_at, @active_ms, @tz_offset_min, @source, @confidence, NULL,
                 @owner)
         ON CONFLICT(id) DO UPDATE SET
           url = excluded.url,
           host = excluded.host,
           path = excluded.path,
           title = excluded.title,
           browser = excluded.browser,
           is_private = excluded.is_private,
           device_id = excluded.device_id,
           started_at = excluded.started_at,
           ended_at = excluded.ended_at,
           active_ms = excluded.active_ms,
           tz_offset_min = excluded.tz_offset_min,
           source = excluded.source,
           confidence = excluded.confidence,
           synced_at = NULL,
           owner = excluded.owner`,
      )
      .run({
        id: session.id,
        url: session.url,
        host: session.host,
        path: session.path,
        title: session.title,
        browser: session.browser,
        is_private: fromBooleanOrNull(session.private),
        device_id: session.deviceId,
        started_at: session.startedAt,
        ended_at: session.endedAt,
        active_ms: session.activeMs,
        tz_offset_min: session.tzOffsetMin,
        source: session.source,
        confidence: session.confidence,
        owner: this.owner,
      });
  }

  /**
   * How many closed sessions are still waiting to be uploaded. Counted in
   * SQL rather than by fetching rows: this is asked repeatedly while the
   * quit dialog counts down, and the rows themselves are not wanted.
   */
  countPendingSync(): number {
    if (!this.isOpen) return 0;
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM url_sessions
         WHERE ended_at IS NOT NULL AND synced_at IS NULL AND owner IS ?`,
      )
      .get(this.owner) as unknown as { count: number };
    return row.count;
  }

  getPendingSync(limit: number): UrlSessionRow[] {
    if (!this.isOpen) return [];
    const rows = this.db
      .prepare(
        `SELECT * FROM url_sessions
         WHERE ended_at IS NOT NULL AND synced_at IS NULL AND owner IS ?
         ORDER BY ended_at ASC
         LIMIT ?`,
      )
      .all(this.owner, limit) as unknown as UrlSessionRawRow[];
    return rows.map(toRow);
  }

  markSynced(ids: string[], syncedAtMs: number): void {
    if (ids.length === 0 || !this.isOpen) return;
    const placeholders = ids.map(() => '?').join(', ');
    this.db
      .prepare(`UPDATE url_sessions SET synced_at = ? WHERE id IN (${placeholders})`)
      .run(syncedAtMs, ...ids);
  }

  /** Never touches an open session (endedAt null), regardless of age. */
  purgeOlderThan(cutoffWallClockMs: number): number {
    const result = this.db
      .prepare('DELETE FROM url_sessions WHERE ended_at IS NOT NULL AND ended_at < ?')
      .run(cutoffWallClockMs);
    return Number(result.changes);
  }

  getById(id: string): UrlSessionRow | null {
    const row = this.db.prepare('SELECT * FROM url_sessions WHERE id = ?').get(id) as unknown as
      | UrlSessionRawRow
      | undefined;
    return row ? toRow(row) : null;
  }

  close(): void {
    if (this.isOpen) this.db.close();
  }
}
