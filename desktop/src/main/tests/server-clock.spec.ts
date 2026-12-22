import { describe, expect, it } from 'vitest';
import { ServerClock } from '../server-clock';
import type { ServerClockStore } from '../server-clock';

function memoryStore(initial: number | null = null) {
  const writes: number[] = [];
  let value = initial;
  const store: ServerClockStore = {
    read: () => value,
    write: (offsetMs) => {
      value = offsetMs;
      writes.push(offsetMs);
    },
  };
  /** What a sign-out does to the offline cache. */
  const clear = () => {
    value = null;
  };
  return { store, writes, clear };
}

const LOCAL = Date.parse('2026-12-02T10:05:00.000Z');

describe('ServerClock', () => {
  it('reads the machine clock until it has heard from the server', () => {
    const clock = new ServerClock(memoryStore().store, () => LOCAL);

    expect(clock.nowIso()).toBe('2026-12-02T10:05:00.000Z');
  });

  it("corrects a clock running ahead by the server's now", () => {
    const clock = new ServerClock(memoryStore().store, () => LOCAL);

    // Sent and answered within the same 200ms, five minutes behind us.
    clock.observe('2026-12-02T10:00:00.100Z', LOCAL, LOCAL + 200);

    expect(clock.offsetMs()).toBe(-300_000);
    expect(clock.nowIso()).toBe('2026-12-02T10:00:00.000Z');
    expect(clock.toServerMs(LOCAL + 1_000)).toBe(
      Date.parse('2026-12-02T10:00:01.000Z'),
    );
  });

  it('keeps the offset across a restart, for a launch that starts offline', () => {
    const { store } = memoryStore();
    new ServerClock(store, () => LOCAL).observe(
      '2026-12-02T10:00:00.000Z',
      LOCAL,
      LOCAL,
    );

    const relaunched = new ServerClock(store, () => LOCAL);

    expect(relaunched.nowIso()).toBe('2026-12-02T10:00:00.000Z');
  });

  it('does not write every jitter of a poll to disk', () => {
    const { store, writes } = memoryStore();
    const clock = new ServerClock(store, () => LOCAL);

    clock.observe('2026-12-02T10:00:00.000Z', LOCAL, LOCAL);
    clock.observe('2026-12-02T10:00:00.300Z', LOCAL, LOCAL);
    clock.observe('2026-12-02T10:00:02.000Z', LOCAL, LOCAL);

    expect(writes).toEqual([-300_000, -298_000]);
    // The in-memory reading still follows every observation.
    expect(clock.offsetMs()).toBe(-298_000);
  });

  it('writes the offset again after the cache was cleared', () => {
    const { store, writes, clear } = memoryStore();
    const clock = new ServerClock(store, () => LOCAL);
    clock.observe('2026-12-02T10:00:00.000Z', LOCAL, LOCAL);

    clear();
    clock.observe('2026-12-02T10:00:00.000Z', LOCAL, LOCAL);

    expect(writes).toEqual([-300_000, -300_000]);
    expect(store.read()).toBe(-300_000);
  });

  it('ignores a server time it cannot read', () => {
    const clock = new ServerClock(memoryStore(-5_000).store, () => LOCAL);

    clock.observe('not a date', LOCAL, LOCAL);

    expect(clock.offsetMs()).toBe(-5_000);
  });
});
