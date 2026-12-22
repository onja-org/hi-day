import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MIGRATIONS, runMigrations } from '../migrations';
import { UrlSessionStore } from '../store';
import type { UrlSession } from '../session-types';

let dir: string;
let dbPath: string;
let store: UrlSessionStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'url-session-store-'));
  dbPath = join(dir, 'sessions.sqlite');
  store = new UrlSessionStore(dbPath);
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function makeSession(overrides: Partial<UrlSession> = {}): UrlSession {
  return {
    id: 'session-1',
    url: 'example.com/a',
    host: 'example.com',
    path: '/a',
    title: 'A',
    browser: 'chrome',
    private: false,
    deviceId: 'device-1',
    startedAt: 1_700_000_000_000,
    endedAt: null,
    activeMs: 0,
    tzOffsetMin: -300,
    source: 'uia',
    confidence: 'displayed',
    ...overrides,
  };
}

describe('UrlSessionStore — migrations', () => {
  it('runs forward cleanly from an empty database', () => {
    const raw = new DatabaseSync(dbPath);
    const migrationIds = raw
      .prepare('SELECT id FROM schema_migrations')
      .all()
      .map((row) => (row as { id: string }).id);
    expect(migrationIds).toContain('0001_create_url_sessions');

    const columns = raw
      .prepare("PRAGMA table_info('url_sessions')")
      .all()
      .map((row) => (row as { name: string }).name);
    expect(columns).toEqual(
      expect.arrayContaining(['id', 'url', 'host', 'source', 'confidence', 'synced_at']),
    );
    raw.close();
  });

  it('rolls a failing migration back entirely — no half-applied schema, no ledger row', () => {
    const failing = {
      id: '9999_failing',
      up: (db: DatabaseSync) => {
        db.exec('CREATE TABLE half_applied (id TEXT)');
        throw new Error('boom');
      },
    };
    MIGRATIONS.push(failing);
    const raw = new DatabaseSync(dbPath);
    try {
      expect(() => runMigrations(raw)).toThrow('boom');
      const tables = raw
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'half_applied'")
        .all();
      expect(tables).toEqual([]);
      const ledger = raw.prepare("SELECT id FROM schema_migrations WHERE id = '9999_failing'").all();
      expect(ledger).toEqual([]);
    } finally {
      MIGRATIONS.pop();
      raw.close();
    }
  });

  it('is idempotent — reopening an existing database does not re-run migrations', () => {
    store.close();
    // Reopening should not throw (e.g. from re-creating an existing table).
    expect(() => new UrlSessionStore(dbPath).close()).not.toThrow();
  });
});

describe('UrlSessionStore — upsert and round-trip', () => {
  it('round-trips every field, including source and confidence', () => {
    const session = makeSession({ private: null, path: null, title: null });
    store.upsert(session);
    const row = store.getById('session-1');
    expect(row).toMatchObject(session);
    expect(row?.syncedAt).toBeNull();
  });

  it('upserting the same id again replaces the row and resets synced_at to NULL', () => {
    store.upsert(makeSession());
    store.markSynced(['session-1'], 5_000);
    expect(store.getById('session-1')?.syncedAt).toBe(5_000);

    store.upsert(makeSession({ activeMs: 999, endedAt: 1_700_000_010_000 }));
    const row = store.getById('session-1');
    expect(row?.activeMs).toBe(999);
    expect(row?.syncedAt).toBeNull();
  });
});

describe('UrlSessionStore — pending sync selection', () => {
  it('only selects closed (endedAt not null), unsynced rows', () => {
    store.upsert(makeSession({ id: 'open', endedAt: null }));
    store.upsert(makeSession({ id: 'closed-unsynced', endedAt: 1_700_000_005_000 }));
    store.upsert(makeSession({ id: 'closed-synced', endedAt: 1_700_000_005_000 }));
    store.markSynced(['closed-synced'], 6_000);

    const pending = store.getPendingSync(10);
    expect(pending.map((r) => r.id)).toEqual(['closed-unsynced']);
  });

  it('respects the limit', () => {
    for (let i = 0; i < 5; i += 1) {
      store.upsert(makeSession({ id: `s${i}`, endedAt: 1_700_000_000_000 + i }));
    }
    expect(store.getPendingSync(2)).toHaveLength(2);
  });
});

describe('UrlSessionStore — private-session invariant (Step 23)', () => {
  it('accepts a private session whose url/host are already stripped', () => {
    expect(() => store.upsert(makeSession({ private: true, url: '', host: '', path: null }))).not.toThrow();
  });

  it('refuses to write a private session with a non-empty url', () => {
    expect(() => store.upsert(makeSession({ private: true, url: 'secret.example.com/a', host: '' }))).toThrow(
      /Refusing to store a private session/,
    );
  });

  it('refuses to write a private session with a non-empty host even if url is empty', () => {
    expect(() => store.upsert(makeSession({ private: true, url: '', host: 'secret.example.com' }))).toThrow(
      /Refusing to store a private session/,
    );
  });

  it('does not throw for a non-private session with a normal url/host', () => {
    expect(() => store.upsert(makeSession({ private: false }))).not.toThrow();
  });

  it('does not throw for private: null (unknown) with a normal url/host', () => {
    expect(() => store.upsert(makeSession({ private: null }))).not.toThrow();
  });
});

describe('UrlSessionStore — purge', () => {
  it('deletes closed rows older than the cutoff, never touches an open session', () => {
    store.upsert(makeSession({ id: 'old-closed', endedAt: 1_000 }));
    store.upsert(makeSession({ id: 'recent-closed', endedAt: 9_000 }));
    store.upsert(makeSession({ id: 'ancient-but-open', startedAt: 500, endedAt: null }));

    const deleted = store.purgeOlderThan(5_000);

    expect(deleted).toBe(1);
    expect(store.getById('old-closed')).toBeNull();
    expect(store.getById('recent-closed')).not.toBeNull();
    expect(store.getById('ancient-but-open')).not.toBeNull();
  });
});

describe('UrlSessionStore — a database it cannot use', () => {
  const garbage = Buffer.alloc(8192, 'not a database ');

  it('deletes a corrupt file and starts empty, instead of failing every launch', () => {
    const corruptPath = join(dir, 'corrupt.sqlite');
    writeFileSync(corruptPath, garbage);
    const lines: string[] = [];

    const recovered = new UrlSessionStore(corruptPath, null, (line) => lines.push(line));
    recovered.upsert(makeSession({ endedAt: 1_700_000_060_000 }));

    expect(recovered.getPendingSync(10)).toHaveLength(1);
    recovered.close();
    expect(readFileSync(corruptPath).subarray(0, 15).toString()).toBe('SQLite format 3');
    expect(lines.join('\n')).toMatch(/is corrupt/);
  });

  it('leaves the path alone when the failure says nothing about the file', () => {
    const blockedPath = join(dir, 'blocked.sqlite');
    mkdirSync(blockedPath);

    expect(() => new UrlSessionStore(blockedPath, null, () => {})).toThrow();
    expect(existsSync(blockedPath)).toBe(true);
  });

  it('empties a corrupt file on sign-out without throwing', () => {
    const corruptPath = join(dir, 'signout.sqlite');
    writeFileSync(corruptPath, garbage);

    expect(UrlSessionStore.forgetAllAt(corruptPath, () => {})).toBe(0);
    expect(readFileSync(corruptPath).includes(garbage.subarray(0, 64))).toBe(false);
  });

  it('reports, without throwing, a sign-out it cannot carry out', () => {
    const blockedPath = join(dir, 'blocked-signout.sqlite');
    mkdirSync(blockedPath);
    const lines: string[] = [];

    expect(UrlSessionStore.forgetAllAt(blockedPath, (line) => lines.push(line))).toBeNull();
    expect(lines.join('\n')).toMatch(/could not delete/);
  });

  it('recovers a corrupt file when another login signs in, without throwing', () => {
    const corruptPath = join(dir, 'login.sqlite');
    writeFileSync(corruptPath, garbage);

    expect(UrlSessionStore.forgetOtherOwnersAt(corruptPath, 'user-2', () => {})).toBe(0);
    expect(readFileSync(corruptPath).subarray(0, 15).toString()).toBe('SQLite format 3');
  });

  it('reports, without throwing, a login clear-out it cannot carry out', () => {
    const blockedPath = join(dir, 'blocked-login.sqlite');
    mkdirSync(blockedPath);

    expect(UrlSessionStore.forgetOtherOwnersAt(blockedPath, 'user-2', () => {})).toBeNull();
  });
});
