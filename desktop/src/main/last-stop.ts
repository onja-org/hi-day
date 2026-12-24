import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from './atomic-file';

/**
 * Why Hi Day, rather than the person, ended the timer. Sent to the server
 * with the stop, so an admin sees it on the timesheet, and kept here so
 * the not-tracking reminder that follows can say it. The same names the
 * backend's `STOP_REASONS` uses.
 */
export type StopReason =
  | 'idle'
  | 'sleep'
  | 'shutdown'
  | 'app_quit'
  | 'app_update'
  | 'app_closed_unexpectedly'
  | 'daily_limit'
  | 'weekly_limit'
  | 'app_not_allowed';

/** The last stop Hi Day made itself, as the reminder needs it. */
export interface LastStop {
  reason: StopReason;
  /** When it stopped, on the server's clock, as the entry's end. */
  at: string;
  /** For an idle stop: how long there had been no input. */
  idleMinutes?: number;
  /** What was being tracked, so "I was working" can carry it on. */
  projectId: string | null;
  taskId: string | null;
}

/**
 * The tray notification's few words for why — the window's reminder has
 * the full sentence (`renderer/stop-reason.ts`), which this side of the
 * tsconfig boundary cannot import.
 */
export function notificationReason(reason: StopReason): string {
  switch (reason) {
    case 'idle':
      return 'no mouse or keyboard activity';
    case 'sleep':
      return 'the computer went to sleep';
    case 'shutdown':
      return 'the computer shut down or restarted';
    case 'app_quit':
      return 'Hi Day was closed';
    case 'app_update':
      return 'Hi Day restarted to install an update';
    case 'app_closed_unexpectedly':
      return 'Hi Day closed unexpectedly';
    case 'daily_limit':
      return 'your daily work-time limit was reached';
    case 'weekly_limit':
      return 'your weekly work-time limit was reached';
    case 'app_not_allowed':
      return 'your organisation stopped allowing tracking from this app';
  }
}

/**
 * Why, when crash recovery ends a timer left open across a gap: what Hi Day
 * wrote down as it went away (`takeAppStop`), so the timesheet and the
 * reminder name the same cause as the launch notice. Nothing written down
 * means nothing saw it go: a crash.
 */
export function recoveredStopReason(
  wentAwayFor: 'update' | 'shutdown' | null | undefined,
): StopReason {
  if (wentAwayFor === 'update') return 'app_update';
  if (wentAwayFor === 'shutdown') return 'shutdown';
  return 'app_closed_unexpectedly';
}

const FILE_NAME = 'last-stop.json';

/**
 * On disk because the reminder that should explain a stop often comes
 * after a relaunch — the reporter's case — and a flag held in memory was
 * gone by then. Cleared once the person starts or stops the timer
 * themselves: the next reminder is then about their own stop.
 */
export class LastStopStore {
  private readonly path: string;

  constructor(userDataDir: string) {
    this.path = join(userDataDir, FILE_NAME);
  }

  load(): LastStop | null {
    if (!existsSync(this.path)) return null;
    try {
      const parsed = JSON.parse(readFileSync(this.path, 'utf-8')) as LastStop;
      return typeof parsed?.reason === 'string' && typeof parsed.at === 'string'
        ? parsed
        : null;
    } catch {
      // A damaged file costs one reminder its reason, never the app.
      return null;
    }
  }

  save(stop: LastStop): void {
    try {
      mkdirSync(join(this.path, '..'), { recursive: true });
      writeFileAtomic(this.path, JSON.stringify(stop));
    } catch (error) {
      console.error('[last-stop] could not save:', error);
    }
  }

  clear(): void {
    try {
      rmSync(this.path, { force: true });
    } catch (error) {
      console.error('[last-stop] could not clear:', error);
    }
  }
}
