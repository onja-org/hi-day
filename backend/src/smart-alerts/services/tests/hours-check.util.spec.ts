import {
  expectedHoursOf,
  expectedSecondsFor,
  hoursFlags,
  isWatched,
  type HoursCheckMember,
} from '../../hours-check.util';
import {
  DEFAULT_SMART_ALERT_SETTINGS,
  type SmartAlertSettings,
} from '../../smart-alerts.util';

const HOUR = 3600;

// 2026-12-21 is a Monday, 2026-12-26 a Saturday.
const MONDAY = '2026-12-21';
const SATURDAY = '2026-12-26';

function settingsWith(
  overrides: Partial<SmartAlertSettings> = {},
): SmartAlertSettings {
  return {
    ...DEFAULT_SMART_ALERT_SETTINGS,
    underHours: {
      enabled: true,
      periods: 'both',
      toleranceMinutes: 60,
      teamIds: null,
    },
    overHours: {
      enabled: true,
      periods: 'both',
      toleranceMinutes: 60,
      teamIds: null,
    },
    ...overrides,
  };
}

function member(
  workedHours: number,
  overrides: Partial<HoursCheckMember> = {},
): HoursCheckMember {
  return {
    membershipId: 'm1',
    teamIds: [],
    expectedSeconds: 8 * HOUR,
    workedSeconds: workedHours * HOUR,
    ...overrides,
  };
}

describe('expectedHoursOf', () => {
  const organisation = {
    expectedWorkDays: [1, 2, 3, 4, 5],
    hoursPerDay: 8,
    expectedWeeklyHours: 40,
  };

  it("uses the Organisation's values when the member has none", () => {
    expect(
      expectedHoursOf(
        {
          expectedWorkDays: null,
          expectedDailyHours: null,
          expectedWeeklyHours: null,
        },
        organisation,
      ),
    ).toEqual({
      expectedWorkDays: [1, 2, 3, 4, 5],
      expectedDailyHours: 8,
      expectedWeeklyHours: 40,
    });
  });

  it("uses the member's own values when set", () => {
    expect(
      expectedHoursOf(
        {
          expectedWorkDays: [1, 3],
          expectedDailyHours: '4.00',
          expectedWeeklyHours: '8.00',
        },
        organisation,
      ),
    ).toEqual({
      expectedWorkDays: [1, 3],
      expectedDailyHours: 4,
      expectedWeeklyHours: 8,
    });
  });
});

describe('expectedSecondsFor', () => {
  const partTimer = {
    expectedWorkDays: [1, 2, 3, 4, 5],
    expectedDailyHours: 4,
    expectedWeeklyHours: 20,
  };

  it("judges a part-timer's day against their own hours", () => {
    expect(expectedSecondsFor('daily', MONDAY, partTimer)).toBe(4 * HOUR);
  });

  it('skips days the person is not expected to work', () => {
    expect(expectedSecondsFor('daily', SATURDAY, partTimer)).toBeNull();
  });

  it("uses the person's weekly target for a week", () => {
    expect(expectedSecondsFor('weekly', MONDAY, partTimer)).toBe(20 * HOUR);
  });

  it('skips the week when there is no weekly target', () => {
    expect(
      expectedSecondsFor('weekly', MONDAY, {
        ...partTimer,
        expectedWeeklyHours: null,
      }),
    ).toBeNull();
  });
});

describe('hoursFlags', () => {
  it('flags someone further short than the limit', () => {
    expect(hoursFlags(settingsWith(), 'daily', [member(5)])).toEqual([
      {
        membershipId: 'm1',
        alert: 'under_hours',
        expectedSeconds: 8 * HOUR,
        workedSeconds: 5 * HOUR,
      },
    ]);
  });

  it('flags someone further over than the limit', () => {
    expect(
      hoursFlags(settingsWith(), 'daily', [member(10)]).map((f) => f.alert),
    ).toEqual(['over_hours']);
  });

  it('does not flag someone exactly at the limit', () => {
    expect(hoursFlags(settingsWith(), 'daily', [member(7)])).toEqual([]);
    expect(hoursFlags(settingsWith(), 'daily', [member(9)])).toEqual([]);
  });

  it('does nothing while the alerts are off', () => {
    expect(
      hoursFlags(DEFAULT_SMART_ALERT_SETTINGS, 'daily', [member(0)]),
    ).toEqual([]);
  });

  it('only checks the periods the alert is set to', () => {
    const dailyOnly = settingsWith({
      underHours: {
        enabled: true,
        periods: 'daily',
        toleranceMinutes: 60,
        teamIds: null,
      },
    });
    expect(hoursFlags(dailyOnly, 'weekly', [member(0)])).toEqual([]);
    expect(hoursFlags(dailyOnly, 'daily', [member(0)])).toHaveLength(1);
  });

  it('only flags members of the chosen teams', () => {
    const teamOnly = settingsWith({
      underHours: {
        enabled: true,
        periods: 'both',
        toleranceMinutes: 60,
        teamIds: ['t1'],
      },
    });
    expect(
      hoursFlags(teamOnly, 'daily', [
        member(0, { membershipId: 'in', teamIds: ['t1'] }),
        member(0, { membershipId: 'out', teamIds: ['t2'] }),
      ]).map((f) => f.membershipId),
    ).toEqual(['in']);
  });

  it('never flags someone left out, even when their team is included', () => {
    const settings = settingsWith({ excludedMembershipIds: ['m1'] });
    expect(
      hoursFlags(settings, 'daily', [member(0, { teamIds: ['t1'] })]),
    ).toEqual([]);
  });
});

describe('isWatched', () => {
  it('is false for someone left out', () => {
    expect(
      isWatched(settingsWith({ excludedMembershipIds: ['m1'] }), 'daily', {
        membershipId: 'm1',
        teamIds: [],
      }),
    ).toBe(false);
  });

  it('is false when no alert covers the period', () => {
    expect(
      isWatched(DEFAULT_SMART_ALERT_SETTINGS, 'daily', {
        membershipId: 'm1',
        teamIds: [],
      }),
    ).toBe(false);
  });

  it('is true for someone an alert could flag', () => {
    expect(
      isWatched(settingsWith(), 'weekly', { membershipId: 'm1', teamIds: [] }),
    ).toBe(true);
  });
});
