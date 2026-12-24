import { existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { pause, readFileIfExists, writeFileAtomic } from './atomic-file';
import { safeStorage } from 'electron';
import { withRecentProject } from './tray-menu';

/** The login file is there but can't be read now — not a sign-out. */
const UNREADABLE = Symbol('unreadable');
/** How long launch waits on a locked login file before showing the login screen. */
const LAUNCH_LOCK_WAIT_MS = 5_000;

export interface StoredSession {
  email: string;
  /** Absent on a session saved before this field existed — falls back to email in the UI. */
  name?: string;
  organisationName: string;
  /**
   * Who and where this session is, for stamping queued data (see
   * session-owner.ts). Absent on a session saved before pairing returned
   * them.
   */
  userId?: string;
  organisationId?: string;
  deviceId: string;
  deviceToken: string;
  /**
   * The Project the timer last tracked against, so a later auto-start or
   * play never re-prompts for it. Optional: absent on a first-ever run,
   * and on a session saved before this field existed.
   */
  lastProjectId?: string;
  /** The Task alongside `lastProjectId`, when one was chosen. */
  lastTaskId?: string | null;
  /**
   * The tray's "Recent projects", most recent first. Absent on a session
   * saved before this field existed — `recentProjectIds` falls back to
   * `lastProjectId` then.
   */
  recentProjectIds?: string[];
  /**
   * Where the Wayland screenshot grant used to be recorded, before it moved
   * to setup-state so signing out no longer forgets it. Still read, so a
   * grant given on an older version carries over.
   */
  waylandScreenshotGranted?: boolean;
}

const SESSION_FILE_NAME = 'session.dat';

/**
 * Persists the device session credential using OS-level encryption
 * (safeStorage) when available. Falls back to plaintext-on-disk when it
 * isn't — e.g. a Linux machine with no keyring daemon running — rather than
 * failing to store the session at all.
 */
export class AuthStore {
  /**
   * The last login read or saved, used while the file is there but can't be
   * read (antivirus, a disk error): a lock is not a sign-out.
   */
  private lastGood: StoredSession | null = null;
  /** Whether launch has already waited on a locked file. */
  private waitedForLock = false;

  constructor(private readonly userDataDir: string) {}

  private get filePath(): string {
    return join(this.userDataDir, SESSION_FILE_NAME);
  }

  load(): StoredSession | null {
    const raw = this.readRaw();
    if (raw === UNREADABLE) {
      // Kept, never written over, and read again on the next call.
      console.warn('[auth-store] login details could not be read; trying again later');
      return this.lastGood;
    }
    if (raw === null) return (this.lastGood = null);
    try {
      const json = safeStorage.isEncryptionAvailable()
        ? safeStorage.decryptString(raw)
        : raw.toString('utf-8');
      return (this.lastGood = JSON.parse(json) as StoredSession);
    } catch {
      // Written under a keyring this machine can no longer decrypt with, or
      // not a session at all: no lock clears that. "No session" sends the
      // person to the login view, which can pair the device again —
      // throwing would reject `auth:status` and strand whatever view is
      // on screen.
      return (this.lastGood = null);
    }
  }

  /**
   * The file's bytes, null for no file, or UNREADABLE. `readFileIfExists`
   * waits out a brief lock; at launch, with no login read yet, a locked
   * file is given a few seconds more before the login screen shows.
   */
  private readRaw(): Buffer | null | typeof UNREADABLE {
    const waitUntil =
      this.lastGood === null && !this.waitedForLock ? Date.now() + LAUNCH_LOCK_WAIT_MS : 0;
    for (;;) {
      try {
        return readFileIfExists(this.filePath);
      } catch {
        if (Date.now() >= waitUntil) {
          this.waitedForLock = true;
          return UNREADABLE;
        }
        pause(250);
      }
    }
  }

  save(session: StoredSession): void {
    const json = JSON.stringify(session);
    const data = safeStorage.isEncryptionAvailable()
      ? safeStorage.encryptString(json)
      : Buffer.from(json, 'utf-8');
    writeFileAtomic(this.filePath, data);
    this.lastGood = session;
  }

  /**
   * Records the Project the timer is now tracking against. A no-op when
   * nothing is stored, so this can be called freely without first checking
   * whether a session exists.
   */
  rememberProject(projectId: string, taskId: string | null): void {
    const session = this.load();
    if (!session) return;
    this.save({
      ...session,
      lastProjectId: projectId,
      lastTaskId: taskId,
      recentProjectIds: withRecentProject(recentProjectIds(session), projectId),
    });
  }

  clear(): void {
    this.lastGood = null;
    if (existsSync(this.filePath)) {
      unlinkSync(this.filePath);
    }
  }
}

/** The Projects the timer ran against lately, most recent first. */
export function recentProjectIds(session: StoredSession): string[] {
  if (session.recentProjectIds) return session.recentProjectIds;
  return session.lastProjectId ? [session.lastProjectId] : [];
}
