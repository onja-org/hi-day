import { escapeHtml } from '../common/escape-html.util';
import {
  describeRange,
  formatSummaryDuration,
} from '../summary-emails/summary-email-content.util';
import type { DayRange } from '../summary-emails/summary-period.util';
import type { CheckPeriod, SmartAlertKind } from './hours-check.util';
import type { NonWorkFlagDetails } from './non-work-check.util';

/** One flagged person, as a line of the morning alert email. */
export interface AlertEmailLine {
  alert: SmartAlertKind;
  period: CheckPeriod;
  name: string;
  expectedSeconds: number | null;
  workedSeconds: number | null;
  details: NonWorkFlagDetails | null;
  /** Their Timesheet (hours) or Apps & URLs report (non-work) for the
   * day or week flagged. */
  url: string;
}

export interface AlertEmailInput {
  organisationName: string;
  /** The day just ended. */
  day: DayRange;
  /** Last week, on the morning after a week ends. */
  week: DayRange | null;
  lines: AlertEmailLine[];
  /** Admins hear about everyone; managers about their teams — the footer
   * says which. */
  readerRole: 'admin' | 'manager';
  unsubscribeUrl: string;
  settingsUrl: string;
}

export interface AlertEmailContent {
  subject: string;
  html: string;
}

const SECTIONS: { alert: SmartAlertKind; title: string }[] = [
  { alert: 'under_hours', title: 'Worked less than expected' },
  { alert: 'over_hours', title: 'Worked more than expected' },
  { alert: 'non_work', title: 'Too much non-work time' },
];

/** "Worked 5h 10m of expected 8h 00m, 2h 50m short." */
export function describeHours(line: AlertEmailLine): string {
  const worked = line.workedSeconds ?? 0;
  const expected = line.expectedSeconds ?? 0;
  const off = Math.abs(worked - expected);
  return `Worked ${formatSummaryDuration(worked)} of expected ${formatSummaryDuration(expected)}, ${formatSummaryDuration(off)} ${worked < expected ? 'short' : 'over'}.`;
}

/** "1h 40m (22%) on non-work apps and sites: youtube.com 48m, Steam 22m." */
export function describeNonWork(details: NonWorkFlagDetails): string {
  const share =
    details.trackedSeconds === 0
      ? 0
      : Math.round((details.nonWorkSeconds * 100) / details.trackedSeconds);
  const top = details.top
    .map((item) => `${item.name} ${formatSummaryDuration(item.seconds)}`)
    .join(', ');
  return `${formatSummaryDuration(details.nonWorkSeconds)} (${share}%) on non-work apps and sites${top ? `: ${top}` : ''}.`;
}

function describe(line: AlertEmailLine): string {
  return line.alert === 'non_work' && line.details
    ? describeNonWork(line.details)
    : describeHours(line);
}

/** The footer's reason, by role: admins switch smart alerts on themselves;
 * a manager only sees their own teams. `organisation` is already escaped. */
export function whyYouGetThis(
  role: 'admin' | 'manager',
  organisation: string,
): string {
  return role === 'admin'
    ? `You get this because you're an admin of ${organisation} and smart alerts are switched on.`
    : `You get this because you manage a team in ${organisation} and an admin switched on smart alerts. You only see people in your teams.`;
}

/**
 * The morning email: one section per alert, yesterday first and then last
 * week, one line per person with a link to their activity. Names and app
 * names are escaped — they're user input.
 */
export function buildAlertEmail(input: AlertEmailInput): AlertEmailContent {
  const organisation = escapeHtml(input.organisationName);
  const count = new Set(input.lines.map((line) => line.name)).size;
  const sections: string[] = [];

  for (const section of SECTIONS) {
    for (const period of ['daily', 'weekly'] as const) {
      const lines = input.lines
        .filter(
          (line) => line.alert === section.alert && line.period === period,
        )
        .sort((a, b) => a.name.localeCompare(b.name));
      if (lines.length === 0) continue;
      const range = period === 'daily' ? input.day : input.week;
      const when = range ? describeRange(range) : '';
      const items = lines
        .map(
          (line) =>
            `<li style="margin:0 0 8px;"><strong>${escapeHtml(line.name)}</strong> — ${escapeHtml(describe(line))} <a href="${escapeHtml(line.url)}">View activity</a></li>`,
        )
        .join('');
      sections.push(
        `<h3 style="margin:24px 0 8px;font-size:15px;color:#121117;">${section.title} · ${period === 'daily' ? 'Yesterday' : 'Last week'} <span style="font-weight:400;color:#4a4852;">(${when})</span></h3><ul style="margin:0;padding-left:20px;font-size:14px;">${items}</ul>`,
      );
    }
  }

  const html = `<div style="max-width:600px;font-family:Arial,Helvetica,sans-serif;color:#121117;line-height:1.5;"><h2 style="margin:0 0 4px;font-size:20px;">Smart alerts for ${organisation}</h2><p style="margin:0;color:#4a4852;font-size:13px;">${count} ${count === 1 ? 'person needs' : 'people need'} a look.</p>${sections.join('')}<p style="margin-top:32px;font-size:12px;color:#4a4852;">${whyYouGetThis(input.readerRole, organisation)} <a href="${input.unsubscribeUrl}">Stop these alerts</a> · <a href="${input.settingsUrl}">Manage emails</a></p></div>`;

  return {
    subject: `Smart alerts: ${count} ${count === 1 ? 'person needs' : 'people need'} a look (${describeRange(input.day)})`,
    html,
  };
}
