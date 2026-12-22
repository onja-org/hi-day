import { DevicePlatform } from '../database/entities/device-platform.enum';
import { TimeEntrySource } from '../database/entities/time-entry-source.enum';

/**
 * Which app a Device's timer counts as: a phone's is `mobile`, a computer's
 * is `agent` (the desktop app). Allowed apps (`allowed-apps.ts`) and the
 * timesheet's source filter both read it.
 */
export function timerSourceFor(platform: DevicePlatform): TimeEntrySource {
  return platform === DevicePlatform.IOS || platform === DevicePlatform.ANDROID
    ? TimeEntrySource.MOBILE
    : TimeEntrySource.AGENT;
}
