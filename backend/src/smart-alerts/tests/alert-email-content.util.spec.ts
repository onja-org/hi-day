import {
  buildAlertEmail,
  countByAlert,
  describeLine,
  shortWeek,
  type AlertEmailInput,
  type AlertEmailLine,
} from '../alert-email-content.util';

const MIN = 60;
const HOUR = 3600;

const line = (overrides: Partial<AlertEmailLine>): AlertEmailLine => ({
  alert: 'under_hours',
  period: 'daily',
  // One person per name, unless a test says otherwise.
  membershipId: overrides.name ?? 'User 1',
  name: 'User 1',
  expectedSeconds: 8 * HOUR,
  workedSeconds: 5 * HOUR + 10 * MIN,
  details: null,
  url: 'https://app.test/timesheet',
  ...overrides,
});

const nonWork = (name: string, minutes: number): AlertEmailLine =>
  line({
    alert: 'non_work',
    name,
    expectedSeconds: null,
    workedSeconds: null,
    details: {
      nonWorkSeconds: minutes * MIN,
      trackedSeconds: 450 * MIN,
      top: [
        { kind: 'site', name: 'youtube.com', seconds: 48 * MIN },
        { kind: 'app', name: 'Steam', seconds: 22 * MIN },
      ],
    },
  });

const input = (
  lines: AlertEmailLine[],
  overrides: Partial<AlertEmailInput> = {},
): AlertEmailInput => ({
  organisationName: 'Acme',
  day: { fromKey: '2026-12-21', toKey: '2026-12-21' },
  week: { fromKey: '2026-12-14', toKey: '2026-12-20' },
  lines,
  readerRole: 'admin',
  viewUrl: 'https://app.test/organisations/7/notifications/n1',
  unsubscribeUrl: 'https://app.test/unsubscribe/alerts?token=t',
  settingsUrl: 'https://app.test/account/edit',
  ...overrides,
});

describe('describeLine', () => {
  it('shows worked of expected, and how far short', () => {
    expect(describeLine(line({}))).toEqual({
      detail: '5h 10m of 8h 00m',
      figure: '−2h 50m',
    });
  });

  it('shows how far over', () => {
    expect(
      describeLine(line({ alert: 'over_hours', workedSeconds: 10 * HOUR })),
    ).toEqual({ detail: '10h 00m of 8h 00m', figure: '+2h 00m' });
  });

  it('shows the share and top apps for non-work time', () => {
    expect(describeLine(nonWork('User 5', 100))).toEqual({
      detail: '22% of tracked time · youtube.com 48m, Steam 22m',
      figure: '1h 40m',
    });
  });
});

describe('shortWeek', () => {
  it('names the month once within a month', () => {
    expect(shortWeek({ fromKey: '2026-12-14', toKey: '2026-12-20' })).toBe(
      'Dec 14–20',
    );
  });

  it('names both months across a month end', () => {
    expect(shortWeek({ fromKey: '2026-11-30', toKey: '2026-12-06' })).toBe(
      'Nov 30 – Dec 6',
    );
  });
});

describe('counting people', () => {
  it('counts two people who share a name as two', () => {
    const { subject } = buildAlertEmail(
      input([
        line({ name: 'Same Name', membershipId: 'm-1' }),
        line({ name: 'Same Name', membershipId: 'm-2' }),
      ]),
    );
    expect(subject).toContain('2 people need a look');
    expect(
      countByAlert([
        line({ name: 'Same Name', membershipId: 'm-1' }),
        line({ name: 'Same Name', membershipId: 'm-2' }),
      ])[0].people,
    ).toBe(2);
  });
});

describe('countByAlert', () => {
  it('counts people per alert, leaving out alerts nobody hit', () => {
    expect(
      countByAlert([
        line({ name: 'User 1' }),
        line({ name: 'User 1', period: 'weekly' }),
        line({ name: 'User 2' }),
        nonWork('User 3', 90),
      ]).map((entry) => `${entry.people} ${entry.label}`),
    ).toEqual(['2 Worked less', '1 Too much non-work time']);
  });
});

describe('buildAlertEmail', () => {
  it('gives the day and how many people, in the subject and header', () => {
    const { subject, html } = buildAlertEmail(
      input([
        line({ name: 'User 1' }),
        line({ name: 'User 1', period: 'weekly' }),
        line({ name: 'User 2' }),
      ]),
    );
    expect(subject).toBe(
      'Smart alerts: 2 people need a look (Mon, Dec 21, 2026)',
    );
    expect(html).toContain('Mon, Dec 21, 2026 · 2 people need a look');
  });

  it('shows a coloured tag per alert', () => {
    const { html } = buildAlertEmail(input([line({}), nonWork('User 5', 100)]));
    expect(html).toContain(
      'background:#ffdcd5;font-size:13px;font-weight:700">1 Worked less</span>',
    );
    expect(html).toContain('>1 Too much non-work time</span>');
    expect(html).not.toContain('Worked more</span>');
  });

  it('orders sections by alert, yesterday before last week', () => {
    const { html } = buildAlertEmail(
      input([
        line({ alert: 'over_hours', name: 'User 2', workedSeconds: 11 * HOUR }),
        line({ period: 'weekly', name: 'User 3' }),
        line({ name: 'User 1' }),
      ]),
    );
    const less = html.indexOf('Worked less than expected · yesterday');
    const lessWeek = html.indexOf(
      'Worked less than expected · last week (Dec 14–20)',
    );
    const more = html.indexOf('Worked more than expected · yesterday');
    expect(less).toBeGreaterThan(-1);
    expect(lessWeek).toBeGreaterThan(less);
    expect(more).toBeGreaterThan(lessWeek);
    expect(html).not.toContain('Too much non-work time ·');
  });

  it('puts the furthest off first in each section', () => {
    const { html } = buildAlertEmail(
      input([
        line({ name: 'Small gap', workedSeconds: 6 * HOUR }),
        line({ name: 'Big gap', workedSeconds: 1 * HOUR }),
        nonWork('Less non-work', 70),
        nonWork('More non-work', 150),
      ]),
    );
    expect(html.indexOf('Big gap')).toBeLessThan(html.indexOf('Small gap'));
    expect(html.indexOf('More non-work')).toBeLessThan(
      html.indexOf('Less non-work'),
    );
  });

  it('counts each section in its title', () => {
    const { html } = buildAlertEmail(
      input([line({ name: 'User 1' }), line({ name: 'User 2' })]),
    );
    expect(html).toContain(
      'Worked less than expected · yesterday <span style="font-weight:400">(2)</span>',
    );
  });

  it('makes each name a blue link to their activity', () => {
    const { html } = buildAlertEmail(input([line({})]));
    expect(html).toContain(
      '<a href="https://app.test/timesheet" style="font:600 14px Arial,sans-serif;color:#3d5afe;text-decoration:none">User 1</a>',
    );
    expect(html).toContain('Tap a name to see their activity.');
  });

  it('escapes names, app names and links', () => {
    const { html } = buildAlertEmail(
      input([
        line({ name: '<b>x</b>', url: 'https://app.test/?a=1&b=2' }),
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
    expect(html).toContain('href="https://app.test/?a=1&amp;b=2"');
  });

  it('shows the five furthest off per section, and links to the rest', () => {
    const lines = Array.from({ length: 8 }, (_, index) =>
      line({ name: `Member ${index}`, workedSeconds: index * HOUR }),
    );
    const { html } = buildAlertEmail(input(lines));

    for (const shown of [0, 1, 2, 3, 4]) {
      expect(html).toContain(`>Member ${shown}</a>`);
    }
    for (const hidden of [5, 6, 7]) {
      expect(html).not.toContain(`>Member ${hidden}</a>`);
    }
    // The section still counts everyone.
    expect(html).toContain('<span style="font-weight:400">(8)</span>');
    expect(html).toContain(
      '<a href="https://app.test/organisations/7/notifications/n1" style="font-size:13px;font-weight:600;color:#3d5afe;text-decoration:none">+ 3 more on Hi Day</a>',
    );
  });

  it('says nothing about more when everyone fits', () => {
    const { html } = buildAlertEmail(input([line({})]));
    expect(html).not.toContain('more on Hi Day');
  });

  it('ends with a button to everyone in Hi Day', () => {
    const { html } = buildAlertEmail(input([line({})]));
    expect(html).toContain(
      'href="https://app.test/organisations/7/notifications/n1"',
    );
    expect(html).toContain('View all on Hi Day');
  });

  it('stays small however many people are flagged', () => {
    const lines = Array.from({ length: 300 }, (_, index) =>
      line({ name: `Member number ${index}`, workedSeconds: index * 60 }),
    );
    const { html } = buildAlertEmail(input(lines));
    expect(Buffer.byteLength(html)).toBeLessThan(20_000);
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
    const { html } = buildAlertEmail(
      input([line({})], { readerRole: 'manager' }),
    );
    expect(html).toContain(
      'You get this because you manage a team in Acme and an admin switched on smart alerts. You only see people in your teams.',
    );
  });

  it('links both ways to stop it', () => {
    const { html } = buildAlertEmail(input([line({})]));
    expect(html).toContain('Stop these alerts');
    expect(html).toContain('href="https://app.test/account/edit"');
  });
});
