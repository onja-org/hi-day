import { isTimerSourceAllowed } from './allowed-apps';

describe('isTimerSourceAllowed', () => {
  it('lets every timer app track under "all"', () => {
    for (const source of ['web', 'agent', 'mobile']) {
      expect(isTimerSourceAllowed(source, 'all')).toBe(true);
    }
  });

  it('allows only the desktop app under "desktop_only"', () => {
    expect(isTimerSourceAllowed('agent', 'desktop_only')).toBe(true);
    expect(isTimerSourceAllowed('mobile', 'desktop_only')).toBe(false);
    expect(isTimerSourceAllowed('web', 'desktop_only')).toBe(false);
  });

  it('allows only the phone app under "mobile_only"', () => {
    expect(isTimerSourceAllowed('mobile', 'mobile_only')).toBe(true);
    expect(isTimerSourceAllowed('agent', 'mobile_only')).toBe(false);
    expect(isTimerSourceAllowed('web', 'mobile_only')).toBe(false);
  });
});
