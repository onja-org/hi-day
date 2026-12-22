import { describe, expect, it } from 'vitest';
import { offersKeepFromReminder, stopReasonMessage } from '../../renderer/stop-reason';

// "You're not tracking time" alone, after a stop the person never made,
// left them to guess — and the reporter guessed "the app stops instantly".
describe('stopReasonMessage: why Hi Day stopped the timer, in plain words', () => {
  it('says how long there was no activity, for an idle stop', () => {
    expect(stopReasonMessage({ reason: 'idle', idleMinutes: 20 }, '10:05')).toBe(
      'Your timer stopped at 10:05 after 20 minutes with no mouse or keyboard activity.',
    );
  });

  it('says one minute, not one minutes', () => {
    expect(stopReasonMessage({ reason: 'idle', idleMinutes: 1 }, '10:05')).toBe(
      'Your timer stopped at 10:05 after 1 minute with no mouse or keyboard activity.',
    );
  });

  it('says the computer went to sleep', () => {
    expect(stopReasonMessage({ reason: 'sleep' }, '10:05')).toBe(
      'Your timer stopped at 10:05 when the computer went to sleep.',
    );
  });

  it('says Hi Day restarted to install an update, as the launch notice does', () => {
    expect(stopReasonMessage({ reason: 'app_update' }, '10:05')).toBe(
      'Your timer stopped at 10:05 when Hi Day restarted to install an update.',
    );
  });

  it('names the daily and the weekly work-time limit apart', () => {
    expect(stopReasonMessage({ reason: 'daily_limit' }, '10:05')).toBe(
      'Your timer stopped at 10:05 when you reached your daily work-time limit.',
    );
    expect(stopReasonMessage({ reason: 'weekly_limit' }, '10:05')).toBe(
      'Your timer stopped at 10:05 when you reached your weekly work-time limit.',
    );
  });

  it('says the organisation stopped allowing tracking from this app', () => {
    // "Allowed apps" is which Hi Day apps may track — web, desktop, mobile —
    // not which programs the person has open.
    expect(stopReasonMessage({ reason: 'app_not_allowed' }, '10:05')).toBe(
      'Your timer stopped at 10:05 when your organisation stopped allowing time tracking from this app.',
    );
  });
});

// Reading, a call, work on paper: all look idle. The ticket asks that an
// idle stop can be taken back from the reminder, the gap flagged for
// admins — and only an idle stop: a limit or a disallowed app was a rule.
describe('offersKeepFromReminder', () => {
  it('offers "I was working" after an idle stop', () => {
    expect(offersKeepFromReminder({ reason: 'idle', idleMinutes: 20 })).toBe(true);
  });

  it('does not after any other stop', () => {
    for (const reason of ['sleep', 'daily_limit', 'weekly_limit', 'app_not_allowed'] as const) {
      expect(offersKeepFromReminder({ reason })).toBe(false);
    }
  });
});
