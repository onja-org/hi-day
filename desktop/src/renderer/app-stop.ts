/**
 * Saying why, whenever Hi Day ends a timer the person did not stop.
 *
 * Every one of these used to be silent: the timer just read 00:00, and
 * when something started it again the person saw "your timer has
 * automatically started" and a split timesheet, with nothing to connect
 * the two. A stop nobody asked for is only trustworthy if it says so.
 */
export type AppStopReason = 'sleep' | 'update' | 'shutdown' | 'crash';

const BECAUSE: Record<AppStopReason, string> = {
  sleep: 'the computer went to sleep',
  update: 'Hi Day restarted to install an update',
  shutdown: 'the computer shut down or restarted',
  crash: 'Hi Day closed unexpectedly',
};

/** `at` is already formatted as the person reads the time, e.g. "10:05". */
export function appStopMessage(reason: AppStopReason, at: string): string {
  return `Your timer stopped at ${at} when ${BECAUSE[reason]}.`;
}

export interface RecoveredTimerCopy {
  title: string;
  message: string;
}

/**
 * The "were you still working?" question after a gap. An update restart
 * leaves the entry open the way a crash does, so it can land here too —
 * and a restart Hi Day chose to make is not "unexpected".
 */
export function recoveredTimerCopy(
  reason: 'update' | null,
  at: string,
  minutes: number,
): RecoveredTimerCopy {
  const since = `Were you still working for the ${minutes} minute${minutes === 1 ? '' : 's'} since then?`;
  if (reason === 'update') {
    return {
      title: 'Hi Day restarted to install an update',
      message: `${appStopMessage('update', at)} ${since}`,
    };
  }
  return {
    title: 'Hi Day stopped unexpectedly',
    message: `Your timer was still running when Hi Day stopped, at ${at}. ${since}`,
  };
}
