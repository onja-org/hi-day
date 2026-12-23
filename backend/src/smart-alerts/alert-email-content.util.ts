import { escapeHtml } from '../common/escape-html.util';
import { emailButton } from '../email/services/email.service';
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
  /** Who it is — what people are counted by, since two can share a name. */
  membershipId: string;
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
  /** This morning's notification in Hi Day, where everyone is listed. */
  viewUrl: string;
  unsubscribeUrl: string;
  settingsUrl: string;
}

export interface AlertEmailContent {
  subject: string;
  html: string;
}

/** People shown per section; the rest are a click away in Hi Day. */
export const EMAIL_LINES_PER_SECTION = 5;

const INK = '#121117';
/** The line under each person. */
const ROW_LINE = 'border-bottom:1px solid #eee';
const MUTED = '#4a4852';

/**
 * The alerts in the order the email shows them, each with its colour: a
 * brand tint behind ink text (the brand's pairing rule) and the full
 * colour for the stripe beside its section title.
 */
const SECTIONS: {
  alert: SmartAlertKind;
  title: string;
  tag: string;
  tint: string;
  stripe: string;
}[] = [
  {
    alert: 'under_hours',
    title: 'Worked less than expected',
    tag: 'Worked less',
    tint: '#ffdcd5',
    stripe: '#ff4f33',
  },
  {
    alert: 'over_hours',
    title: 'Worked more than expected',
    tag: 'Worked more',
    tint: '#fff0c4',
    stripe: '#ffc72c',
  },
  {
    alert: 'non_work',
    title: 'Too much non-work time',
    tag: 'Too much non-work time',
    tint: '#dde3ff',
    stripe: '#3d5afe',
  },
];

/** How far off someone was: what each section is sorted by, biggest first. */
function gapOf(line: AlertEmailLine): number {
  if (line.alert === 'non_work') return line.details?.nonWorkSeconds ?? 0;
  return Math.abs((line.workedSeconds ?? 0) - (line.expectedSeconds ?? 0));
}

/** The grey detail and the bold figure on the right of a line:
 * "5h 10m of 8h 00m" and "−2h 50m"; or "22% of tracked time ·
 * youtube.com 48m, Steam 22m" and "1h 40m". */
export function describeLine(line: AlertEmailLine): {
  detail: string;
  figure: string;
} {
  if (line.alert === 'non_work' && line.details) {
    const { nonWorkSeconds, trackedSeconds, top } = line.details;
    const share =
      trackedSeconds === 0
        ? 0
        : Math.round((nonWorkSeconds * 100) / trackedSeconds);
    const apps = top
      .map((item) => `${item.name} ${formatSummaryDuration(item.seconds)}`)
      .join(', ');
    return {
      detail: `${share}% of tracked time${apps ? ` · ${apps}` : ''}`,
      figure: formatSummaryDuration(nonWorkSeconds),
    };
  }
  const worked = line.workedSeconds ?? 0;
  const expected = line.expectedSeconds ?? 0;
  return {
    detail: `${formatSummaryDuration(worked)} of ${formatSummaryDuration(expected)}`,
    figure: `${worked < expected ? '−' : '+'}${formatSummaryDuration(Math.abs(worked - expected))}`,
  };
}

function monthDay(dateKey: string): { month: string; day: number } {
  const [year, month, day] = dateKey.split('-').map(Number);
  return {
    month: new Intl.DateTimeFormat('en-US', {
      timeZone: 'UTC',
      month: 'short',
    }).format(new Date(Date.UTC(year, month - 1, day))),
    day,
  };
}

/** "Dec 14–20", or "Nov 30 – Dec 6" across a month end. */
export function shortWeek(range: DayRange): string {
  const from = monthDay(range.fromKey);
  const to = monthDay(range.toKey);
  return from.month === to.month
    ? `${from.month} ${from.day}–${to.day}`
    : `${from.month} ${from.day} – ${to.month} ${to.day}`;
}

/** People each alert caught, yesterday and last week together, as
 * coloured tags — leaving out alerts nobody hit. */
export function countByAlert(
  lines: readonly AlertEmailLine[],
): { label: string; people: number; tint: string }[] {
  return SECTIONS.map((section) => ({
    label: section.tag,
    tint: section.tint,
    people: new Set(
      lines
        .filter((line) => line.alert === section.alert)
        .map((line) => line.membershipId),
    ).size,
  })).filter((entry) => entry.people > 0);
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

/** One person: blue name linking to their activity, grey detail, and how
 * far off they were on the right. */
function row(line: AlertEmailLine): string {
  const { detail, figure } = describeLine(line);
  return `<tr><td style="${ROW_LINE}"><a href="${escapeHtml(line.url)}" style="font:600 14px Arial,sans-serif;color:#3d5afe;text-decoration:none">${escapeHtml(line.name)}</a> · ${escapeHtml(detail)}</td><td align="right" nowrap style="${ROW_LINE};font:700 14px Arial,sans-serif;color:${INK}">${figure}</td></tr>`;
}

/**
 * The morning email: coloured tags counting each alert, then one section
 * per alert — yesterday, then last week — with the five furthest off in
 * each and a link to everyone else in Hi Day. Names and app names are
 * escaped: they're user input.
 */
export function buildAlertEmail(input: AlertEmailInput): AlertEmailContent {
  const organisation = escapeHtml(input.organisationName);
  const count = new Set(input.lines.map((line) => line.membershipId)).size;
  const people = `${count} ${count === 1 ? 'person needs' : 'people need'} a look`;

  const tags = countByAlert(input.lines)
    .map(
      (entry) =>
        `<span style="display:inline-block;margin:0 6px 6px 0;padding:3px 10px;border-radius:999px;background:${entry.tint};font-size:13px;font-weight:700">${entry.people} ${entry.label}</span>`,
    )
    .join('');

  const sections: string[] = [];
  for (const section of SECTIONS) {
    for (const period of ['daily', 'weekly'] as const) {
      const lines = input.lines
        .filter(
          (line) => line.alert === section.alert && line.period === period,
        )
        .sort((a, b) => gapOf(b) - gapOf(a) || a.name.localeCompare(b.name));
      if (lines.length === 0) continue;
      const when =
        period === 'daily'
          ? 'yesterday'
          : `last week${input.week ? ` (${shortWeek(input.week)})` : ''}`;
      const hidden = lines.length - EMAIL_LINES_PER_SECTION;
      const more =
        hidden > 0
          ? `<tr><td colspan="2" style="padding-top:8px"><a href="${escapeHtml(input.viewUrl)}" style="font-size:13px;font-weight:600;color:#3d5afe;text-decoration:none">+ ${hidden} more on Hi Day</a></td></tr>`
          : '';
      sections.push(
        `<div style="margin:24px 0 4px;padding:8px 10px;background:${section.tint};border-left:4px solid ${section.stripe};border-radius:4px;font-size:13px;font-weight:700;letter-spacing:0.04em;text-transform:uppercase">${section.title} · ${when} <span style="font-weight:400">(${lines.length})</span></div><table role="presentation" width="100%" cellpadding="5" cellspacing="0" style="border-collapse:collapse;font-size:12px;color:${MUTED}">${lines.slice(0, EMAIL_LINES_PER_SECTION).map(row).join('')}${more}</table>`,
      );
    }
  }

  const html = `<div style="max-width:560px;font-family:Arial,Helvetica,sans-serif;color:${INK};line-height:1.4;"><h2 style="margin:0 0 4px;font-size:20px;">Smart alerts for ${organisation}</h2><p style="margin:0;color:${MUTED};">${describeRange(input.day)} · ${people}</p><p style="margin:12px 0 0">${tags}</p>${sections.join('')}<div style="margin-top:24px">${emailButton(escapeHtml(input.viewUrl), 'View all on Hi Day')}</div><p style="margin-top:24px;font-size:12px;color:${MUTED};">Tap a name to see their activity. ${whyYouGetThis(input.readerRole, organisation)} <a href="${input.unsubscribeUrl}">Stop these alerts</a> · <a href="${input.settingsUrl}">Manage emails</a></p></div>`;

  return {
    subject: `Smart alerts: ${people} (${describeRange(input.day)})`,
    html,
  };
}
