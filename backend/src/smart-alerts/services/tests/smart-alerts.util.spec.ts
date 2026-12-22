import {
  DEFAULT_SMART_ALERT_SETTINGS,
  referencedIds,
  settingsInEffect,
  SmartAlertSettings,
  withDefaults,
} from '../../smart-alerts.util';

function settingsWith(change: Partial<SmartAlertSettings>): SmartAlertSettings {
  return { ...DEFAULT_SMART_ALERT_SETTINGS, ...change };
}

describe('smart alerts settings', () => {
  it('starts with every alert switched off', () => {
    const settings = withDefaults(undefined);
    expect(settings.underHours.enabled).toBe(false);
    expect(settings.overHours.enabled).toBe(false);
    expect(settings.nonWork.enabled).toBe(false);
    expect(settings.excludedMembershipIds).toEqual([]);
  });

  it('fills in values a stored copy lacks', () => {
    const settings = withDefaults({
      nonWork: { enabled: true, mode: 'percent' } as never,
    });
    expect(settings.nonWork).toEqual({
      enabled: true,
      mode: 'percent',
      minutes: 60,
      percent: 20,
      teamIds: null,
    });
    expect(settings.underHours).toEqual(
      DEFAULT_SMART_ALERT_SETTINGS.underHours,
    );
  });

  describe('settingsInEffect', () => {
    const monday = new Date('2026-12-21T00:00:00.000Z');
    const tuesday = new Date('2026-12-22T00:00:00.000Z');
    const on = settingsWith({
      underHours: { ...DEFAULT_SMART_ALERT_SETTINGS.underHours, enabled: true },
    });
    const savedMondayAfternoon = {
      createdAt: new Date('2026-12-21T15:00:00.000Z'),
      settings: on,
    };

    it('keeps the old settings for the rest of the day a change was made', () => {
      expect(settingsInEffect([savedMondayAfternoon], monday)).toEqual(
        DEFAULT_SMART_ALERT_SETTINGS,
      );
    });

    it('applies a change from the next day', () => {
      expect(settingsInEffect([savedMondayAfternoon], tuesday)).toEqual(on);
    });

    it('leaves people out straight away, even for the day of the change', () => {
      const onAndLeftOut = {
        createdAt: new Date('2026-12-21T15:00:00.000Z'),
        settings: { ...on, excludedMembershipIds: ['member-1'] },
      };
      const earlier = {
        createdAt: new Date('2026-12-20T09:00:00.000Z'),
        settings: DEFAULT_SMART_ALERT_SETTINGS,
      };

      const checked = settingsInEffect([earlier, onAndLeftOut], monday);
      // The alert switched on that afternoon waits for Tuesday…
      expect(checked.underHours.enabled).toBe(false);
      // …but the person left out is left out of Monday already.
      expect(checked.excludedMembershipIds).toEqual(['member-1']);
    });

    it('uses the latest copy saved before the period began', () => {
      const off = {
        createdAt: new Date('2026-12-20T09:00:00.000Z'),
        settings: DEFAULT_SMART_ALERT_SETTINGS,
      };
      expect(settingsInEffect([savedMondayAfternoon, off], tuesday)).toEqual(
        on,
      );
    });
  });

  it('lists every team and person the settings name, once each', () => {
    const settings = settingsWith({
      underHours: {
        ...DEFAULT_SMART_ALERT_SETTINGS.underHours,
        teamIds: ['team-a', 'team-b'],
      },
      nonWork: { ...DEFAULT_SMART_ALERT_SETTINGS.nonWork, teamIds: ['team-a'] },
      excludedMembershipIds: ['member-1', 'member-1'],
    });
    expect(referencedIds(settings)).toEqual({
      teamIds: ['team-a', 'team-b'],
      membershipIds: ['member-1'],
    });
  });
});
