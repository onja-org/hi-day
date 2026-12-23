import {
  buildAlertEmail,
  describeHours,
  describeNonWork,
  type AlertEmailLine,
} from '../alert-email-content.util';

const MIN = 60;
const HOUR = 3600;

const line = (overrides: Partial<AlertEmailLine>): AlertEmailLine => ({
  alert: 'under_hours',
  period: 'daily',
  name: 'User 1',
  expectedSeconds: 8 * HOUR,
  workedSeconds: 5 * HOUR + 10 * MIN,
  details: null,
  url: 'https://app.test/timesheet',
  ...overrides,
});

const input = (lines: AlertEmailLine[]) => ({
  organisationName: 'Acme',
  day: { fromKey: '2026-12-21', toKey: '2026-12-21' },
  week: { fromKey: '2026-12-14', toKey: '2026-12-20' },
  lines,
  readerRole: 'admin' as const,
  unsubscribeUrl: 'https://app.test/unsubscribe/alerts?token=t',
  settingsUrl: 'https://app.test/account/edit',
});

describe('describeHours', () => {
  it('says how far short someone was', () => {
    expect(describeHours(line({}))).toBe(
      'Worked 5h 10m of expected 8h 00m, 2h 50m short.',
    );
  });

  it('says how far over someone was', () => {
    expect(
      describeHours(line({ alert: 'over_hours', workedSeconds: 10 * HOUR })),
    ).toBe('Worked 10h 00m of expected 8h 00m, 2h 00m over.');
  });
});

describe('describeNonWork', () => {
  it('gives the time, the share and the top apps and websites', () => {
    expect(
      describeNonWork({
        nonWorkSeconds: 100 * MIN,
        trackedSeconds: 450 * MIN,
        top: [
          { kind: 'site', name: 'youtube.com', seconds: 48 * MIN },
          { kind: 'site', name: 'facebook.com', seconds: 30 * MIN },
          { kind: 'app', name: 'Steam', seconds: 22 * MIN },
        ],
      }),
    ).toBe(
      '1h 40m (22%) on non-work apps and sites: youtube.com 48m, facebook.com 30m, Steam 22m.',
    );
  });
});

describe('buildAlertEmail', () => {
  it('groups lines by alert, yesterday before last week', () => {
    const { html } = buildAlertEmail(
      input([
        line({ alert: 'over_hours', name: 'User 2', workedSeconds: 11 * HOUR }),
        line({ period: 'weekly', name: 'User 3' }),
        line({ name: 'User 1' }),
      ]),
    );
    const less = html.indexOf('Worked less than expected · Yesterday');
    const lessWeek = html.indexOf('Worked less than expected · Last week');
    const more = html.indexOf('Worked more than expected · Yesterday');
    expect(less).toBeGreaterThan(-1);
    expect(lessWeek).toBeGreaterThan(less);
    expect(more).toBeGreaterThan(lessWeek);
    expect(html).not.toContain('Too much non-work time');
  });

  it('counts people, not lines, in the subject', () => {
    const { subject } = buildAlertEmail(
      input([
        line({ name: 'User 1' }),
        line({ name: 'User 1', period: 'weekly' }),
        line({ name: 'User 2' }),
      ]),
    );
    expect(subject).toBe(
      'Smart alerts: 2 people need a look (Mon, Dec 21, 2026)',
    );
  });

  it('links each person and both ways to stop it', () => {
    const { html } = buildAlertEmail(input([line({})]));
    expect(html).toContain('href="https://app.test/timesheet"');
    expect(html).toContain('Stop these alerts');
    expect(html).toContain('href="https://app.test/account/edit"');
  });

  it('escapes names and app names', () => {
    const { html } = buildAlertEmail(
      input([
        line({ name: '<b>x</b>' }),
        line({
          alert: 'non_work',
          name: 'User 2',
          details: {
            nonWorkSeconds: 2 * HOUR,
            trackedSeconds: 8 * HOUR,
            top: [{ kind: 'app', name: '<script>', seconds: 2 * HOUR }],
          },
        }),
      ]),
    );
    expect(html).not.toContain('<b>x</b>');
    expect(html).not.toContain('<script>');
  });
});

describe('the footer', () => {
  it("tells an admin it's because they're an admin", () => {
    const { html } = buildAlertEmail(input([line({})]));
    expect(html).toContain(
      "You get this because you're an admin of Acme and smart alerts are switched on.",
    );
    expect(html).not.toContain('your admin');
  });

  it('tells a manager they only see their own teams', () => {
    const { html } = buildAlertEmail({
      ...input([line({})]),
      readerRole: 'manager',
    });
    expect(html).toContain(
      'You get this because you manage a team in Acme and an admin switched on smart alerts. You only see people in your teams.',
    );
  });
});
