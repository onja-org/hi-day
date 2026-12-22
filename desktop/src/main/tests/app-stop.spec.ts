import { describe, expect, it } from 'vitest';
import { appStopMessage, recoveredTimerCopy } from '../../renderer/app-stop';

// When Hi Day ends a running timer itself — because the computer shut down
// or restarted, or went to sleep — the person never pressed Stop. Coming
// back, they were shown "your timer has automatically started" and a split
// timesheet, with nothing saying why it had stopped.
describe('appStopMessage: why the timer stopped, in plain words', () => {
  it('says the computer went to sleep, and when', () => {
    expect(appStopMessage('sleep', '10:05')).toBe(
      'Your timer stopped at 10:05 when the computer went to sleep.',
    );
  });

  it('says Hi Day restarted to install an update, and when', () => {
    expect(appStopMessage('update', '10:05')).toBe(
      'Your timer stopped at 10:05 when Hi Day restarted to install an update.',
    );
  });

  it('says the computer shut down or restarted, and when', () => {
    expect(appStopMessage('shutdown', '10:05')).toBe(
      'Your timer stopped at 10:05 when the computer shut down or restarted.',
    );
  });

  it('says Hi Day closed unexpectedly, and when', () => {
    // A crash with the relaunch over an hour later: the entry is ended
    // where Hi Day was last seen, which used to happen without a word.
    expect(appStopMessage('crash', '10:05')).toBe(
      'Your timer stopped at 10:05 when Hi Day closed unexpectedly.',
    );
  });
});

// An update restart now leaves the entry open, as a crash does, so a long
// one ends up at the same "were you still working?" question. It must not
// call a restart Hi Day chose to make "unexpected".
describe('recoveredTimerCopy: the question after a gap', () => {
  it('says it was the update, not a crash', () => {
    expect(recoveredTimerCopy('update', '10:05', 12)).toEqual({
      title: 'Hi Day restarted to install an update',
      message:
        'Your timer stopped at 10:05 when Hi Day restarted to install an update. ' +
        'Were you still working for the 12 minutes since then?',
    });
  });

  it('keeps the crash wording when nothing says why it stopped', () => {
    expect(recoveredTimerCopy(null, '10:05', 1)).toEqual({
      title: 'Hi Day stopped unexpectedly',
      message:
        'Your timer was still running when Hi Day stopped, at 10:05. ' +
        'Were you still working for the 1 minute since then?',
    });
  });
});
