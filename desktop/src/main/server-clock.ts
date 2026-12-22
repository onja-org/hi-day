/**
 * Where the offset is kept between launches — the offline cache in main,
 * memory in tests. The bug this exists for happens offline, often after a
 * restart, so an offset learned only in memory would be gone exactly when
 * it is needed.
 */
export interface ServerClockStore {
  read(): number | null;
  write(offsetMs: number): void;
}

/**
 * A change smaller than this is network jitter, not a different clock, and
 * is not worth a write to disk on every fifteen-second poll.
 */
const PERSIST_THRESHOLD_MS = 1_000;

/**
 * The server's idea of now, read off this machine's clock plus the offset
 * the server last showed it to be wrong by.
 *
 * Every instant main stamps and later sends — a stop, a pause, a start
 * queued offline, where input stopped before a sleep — is checked against
 * the server's clock, not this one. Stamped with a clock running ahead, a
 * queued stop reached the server dated in the future and was refused, and
 * the timer carried on after the person had stopped. The renderer already
 * corrects its own stamps this way (`serverOffsetMs`); this is main's.
 *
 * Durations — how long input has been idle, how long until a retry — stay
 * on the raw clock: an offset added to both ends of one cancels out, and
 * added to one end only is wrong.
 */
export class ServerClock {
  private offset: number;

  constructor(
    private readonly store: ServerClockStore,
    private readonly localNow: () => number = Date.now,
  ) {
    this.offset = store.read() ?? 0;
  }

  /**
   * Learns the offset from a server's `now`, taken as the midpoint of the
   * request that fetched it — the server answered somewhere in between,
   * and the middle is the best single guess. Ignores anything unparseable.
   */
  observe(serverNow: string, sentAtMs: number, receivedAtMs: number): void {
    const server = Date.parse(serverNow);
    if (Number.isNaN(server)) return;
    this.offset = Math.round(server - (sentAtMs + receivedAtMs) / 2);
    // Against what is stored, not what this last wrote: a sign-out clears
    // the cache, and the same offset heard again must still be written.
    const stored = this.store.read();
    if (stored === null || Math.abs(this.offset - stored) >= PERSIST_THRESHOLD_MS) {
      this.store.write(this.offset);
    }
  }

  /** How far the server's clock is ahead of this machine's; negative if behind. */
  offsetMs(): number {
    return this.offset;
  }

  /** Now, by the server's clock. */
  nowMs(): number {
    return this.localNow() + this.offset;
  }

  /** Now, by the server's clock, as the ISO string every timer call carries. */
  nowIso(): string {
    return new Date(this.nowMs()).toISOString();
  }

  /** An instant read off this machine's clock, moved onto the server's. */
  toServerMs(localMs: number): number {
    return localMs + this.offset;
  }
}
