import { DevicePlatform } from '../database/entities/device-platform.enum';
import { TimeEntrySource } from '../database/entities/time-entry-source.enum';
import { timerSourceFor } from './timer-source';

describe('timerSourceFor', () => {
  it('counts a phone as the mobile app', () => {
    expect(timerSourceFor(DevicePlatform.IOS)).toBe(TimeEntrySource.MOBILE);
    expect(timerSourceFor(DevicePlatform.ANDROID)).toBe(TimeEntrySource.MOBILE);
  });

  it('counts a computer as the desktop app', () => {
    for (const platform of [
      DevicePlatform.WINDOWS,
      DevicePlatform.MACOS,
      DevicePlatform.LINUX,
    ]) {
      expect(timerSourceFor(platform)).toBe(TimeEntrySource.AGENT);
    }
  });
});
