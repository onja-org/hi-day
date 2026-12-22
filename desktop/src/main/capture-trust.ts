import type { AppUrlTracking } from './api-client';

/** How often the offline cutoff is looked at again with nothing else to prompt it. */
export const CAPTURE_TRUST_CHECK_INTERVAL_MS = 60 * 1000;

/**
 * Whether URL capture should exist at all. It rides the same seven-day
 * cutoff as screenshots and window tracking (ADR-0025): left out, a
 * machine offline for a month recorded every site visited and uploaded
 * the lot on reconnect, long after an admin may have switched it off.
 */
export function urlCaptureWanted(
  appUrlTracking: AppUrlTracking,
  signedIn: boolean,
  mayCapture: boolean,
): boolean {
  return appUrlTracking === 'apps_urls' && signedIn && mayCapture;
}

export interface CaptureTrustWatchDeps {
  /** Whether capture may run right now — main's `captureAllowed`. */
  allowed: () => boolean;
  /** Re-applies every capture gate — main's `recomputeSampling`. */
  reapply: () => void;
  intervalMs?: number;
  setInterval?: (callback: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearInterval?: (handle: ReturnType<typeof setInterval>) => void;
}

/**
 * Re-applies the capture gates when the offline cutoff is crossed, in
 * either direction.
 *
 * They were only applied when a setting or the timer changed, and offline
 * neither does: the settings poll fails, so it reports no change. The
 * seven days passed with nothing to notice them, and capture carried on.
 * The way back had the same gap — the first poll after reconnecting
 * agrees with the cached settings, so capture stayed off until something
 * unrelated changed.
 */
export class CaptureTrustWatch {
  private lastApplied: boolean | null = null;
  private handle: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly deps: CaptureTrustWatchDeps) {}

  /** Records what the gates were just applied with. */
  applied(mayCapture: boolean): void {
    this.lastApplied = mayCapture;
  }

  start(): void {
    if (this.handle) return;
    const set = this.deps.setInterval ?? setInterval;
    this.handle = set(() => this.check(), this.deps.intervalMs ?? CAPTURE_TRUST_CHECK_INTERVAL_MS);
  }

  stop(): void {
    if (!this.handle) return;
    (this.deps.clearInterval ?? clearInterval)(this.handle);
    this.handle = null;
  }

  /** Before anything was applied there is nothing to correct: startup applies them itself. */
  check(): void {
    if (this.lastApplied === null) return;
    if (this.deps.allowed() !== this.lastApplied) this.deps.reapply();
  }
}
