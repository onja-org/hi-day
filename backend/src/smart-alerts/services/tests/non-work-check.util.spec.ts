import {
  isOverNonWorkLimit,
  isWatchedForNonWork,
  nonWorkReportPath,
  nonWorkDetails,
} from '../../non-work-check.util';
import {
  DEFAULT_SMART_ALERT_SETTINGS,
  type NonWorkAlertSettings,
  type SmartAlertSettings,
} from '../../smart-alerts.util';

const MIN = 60;

const minutesLimit: NonWorkAlertSettings = {
  enabled: true,
  mode: 'minutes',
  minutes: 60,
  percent: 20,
  teamIds: null,
};
const percentLimit: NonWorkAlertSettings = { ...minutesLimit, mode: 'percent' };

const on: SmartAlertSettings = {
  ...DEFAULT_SMART_ALERT_SETTINGS,
  nonWork: minutesLimit,
};

describe('isOverNonWorkLimit', () => {
  it('flags more non-work minutes than allowed', () => {
    expect(
      isOverNonWorkLimit(minutesLimit, {
        nonWorkSeconds: 61 * MIN,
        trackedSeconds: 480 * MIN,
      }),
    ).toBe(true);
  });

  it('does not flag exactly at the minutes limit', () => {
    expect(
      isOverNonWorkLimit(minutesLimit, {
        nonWorkSeconds: 60 * MIN,
        trackedSeconds: 480 * MIN,
      }),
    ).toBe(false);
  });

  it('flags a bigger share of tracked time than allowed', () => {
    // 100 of 450 minutes is 22%.
    expect(
      isOverNonWorkLimit(percentLimit, {
        nonWorkSeconds: 100 * MIN,
        trackedSeconds: 450 * MIN,
      }),
    ).toBe(true);
  });

  it('does not flag exactly at the percent limit', () => {
    expect(
      isOverNonWorkLimit(percentLimit, {
        nonWorkSeconds: 20 * MIN,
        trackedSeconds: 100 * MIN,
      }),
    ).toBe(false);
  });

  it('never flags a day with no non-work time', () => {
    expect(
      isOverNonWorkLimit(
        { ...minutesLimit, minutes: 1 },
        { nonWorkSeconds: 0, trackedSeconds: 0 },
      ),
    ).toBe(false);
  });
});

describe('nonWorkDetails', () => {
  it('takes the share of all app and site time, unlabelled included', () => {
    expect(
      nonWorkDetails(
        {
          coreSeconds: 300 * MIN,
          nonCoreSeconds: 100 * MIN,
          unclassifiedSeconds: 50 * MIN,
        },
        [],
      ),
    ).toEqual({
      nonWorkSeconds: 100 * MIN,
      trackedSeconds: 450 * MIN,
      top: [],
    });
  });

  it('keeps the top 3 non-work apps and websites', () => {
    const items = [
      { kind: 'site' as const, name: 'youtube.com', seconds: 48 * MIN },
      { kind: 'site' as const, name: 'facebook.com', seconds: 30 * MIN },
      { kind: 'app' as const, name: 'Steam', seconds: 22 * MIN },
      { kind: 'app' as const, name: 'Spotify', seconds: 5 * MIN },
    ];
    expect(
      nonWorkDetails(
        { coreSeconds: 0, nonCoreSeconds: 105 * MIN, unclassifiedSeconds: 0 },
        items,
      ).top.map((item) => item.name),
    ).toEqual(['youtube.com', 'facebook.com', 'Steam']);
  });
});

describe('isWatchedForNonWork', () => {
  const member = { membershipId: 'm1', teamIds: ['t1'] };

  it('is false while the alert is off', () => {
    expect(isWatchedForNonWork(DEFAULT_SMART_ALERT_SETTINGS, member)).toBe(
      false,
    );
  });

  it('is false for someone left out, even when their team is included', () => {
    expect(
      isWatchedForNonWork(
        {
          ...on,
          nonWork: { ...minutesLimit, teamIds: ['t1'] },
          excludedMembershipIds: ['m1'],
        },
        member,
      ),
    ).toBe(false);
  });

  it('only watches members of the chosen teams', () => {
    const teamOnly = { ...on, nonWork: { ...minutesLimit, teamIds: ['t2'] } };
    expect(isWatchedForNonWork(teamOnly, member)).toBe(false);
    expect(isWatchedForNonWork(on, member)).toBe(true);
  });
});

describe('nonWorkReportPath', () => {
  it('links to the Apps & URLs report for that person on that fixed day', () => {
    expect(nonWorkReportPath(42, 'm-1', '2026-12-21')).toBe(
      '/organisations/42/reports/apps-and-urls?membershipId=m-1&date=2026-12-21',
    );
  });
});
