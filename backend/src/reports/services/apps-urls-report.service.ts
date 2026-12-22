import {
  BadRequestException,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import {
  APP_EVENT_SAMPLE_SECONDS,
  runLookbackStart,
} from '../../common/app-event-samples.util';
import { actsAsManager } from '../../common/manager-scope.util';
import { addDaysToKey, startOfDayInZone } from '../../common/zoned-time.util';
import { MembershipRole } from '../../database/entities/membership-role.enum';
import { MembershipStatus } from '../../database/entities/membership-status.enum';
import { Membership } from '../../database/entities/membership.entity';
import { UrlSessionConfidence } from '../../database/entities/url-session-confidence.enum';
import { MembershipsService } from '../../members/services/memberships.service';
import { OrganisationsService } from '../../organisations/services/organisations.service';
import { unknownWebsiteLabel } from '../../url-sessions/services/url-sessions.service';

/** The longest range the report covers, whatever the team's size. */
export const APPS_URLS_MAX_DAYS = 31;

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export interface AppsUrlsReportQuery {
  /** First day, YYYY-MM-DD, on the organisation's calendar. */
  from: string;
  /** Last day, inclusive. */
  to: string;
  /** "all" widens past the caller only for an admin or a team manager. */
  scope: 'me' | 'all';
  /** On "all": only these members, when any are given. */
  memberIds: string[];
  /** On "all": only members of these teams, when any are given. */
  teamIds: string[];
}

/** One app's or website's time for one member, in one project, on one day. */
export interface AppsUrlsReportItem {
  dateKey: string;
  membershipId: string;
  memberName: string;
  /** null: time covered by a time entry with no project. */
  projectId: string | null;
  kind: 'app' | 'site';
  /** The app's name, or the site's host (or "Unknown website (…)"). */
  label: string;
  seconds: number;
}

interface ReportMember {
  id: string;
  name: string;
}

interface AppRow {
  dateKey: string;
  membershipId: string;
  projectId: string | null;
  appName: string;
  samples: string;
}

interface SiteRow {
  dateKey: string;
  membershipId: string;
  projectId: string | null;
  host: string;
  browser: string;
  urlUnknown: boolean;
  activeMs: string;
}

/**
 * Each member's tracked time cut into pieces no two of which overlap, with
 * the project of the time entry it came from. Where entries overlap, the one
 * that started first keeps the overlap, so no sample is counted twice.
 * Params: $1 organisation, $2 members, $3/$4 the range's first and last
 * instant (end exclusive).
 */
const COVERAGE_SQL = `
  entries AS (
    SELECT e."membershipId", e."projectId", e."startedAt",
           COALESCE(e."endedAt", 'infinity') AS "endedAt",
           MAX(COALESCE(e."endedAt", 'infinity')) OVER (
             PARTITION BY e."membershipId" ORDER BY e."startedAt", e."id"
             ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
           ) AS "earlierEnd"
    FROM "time_entries" e
    WHERE e."organisationId" = $1
      AND e."membershipId" = ANY($2::uuid[])
      AND e."startedAt" < $4
      AND (e."endedAt" IS NULL OR e."endedAt" > $3)
  ),
  coverage AS (
    SELECT "membershipId", "projectId",
           GREATEST("startedAt", COALESCE("earlierEnd", '-infinity')) AS "start",
           "endedAt" AS "end"
    FROM entries
    WHERE "endedAt" > GREATEST("startedAt", COALESCE("earlierEnd", '-infinity'))
  )`;

/** The report's days. Params: $5 keys, $6 starts, $7 ends (exclusive). */
const DAYS_SQL = `
  days AS (
    SELECT * FROM unnest($5::text[], $6::timestamptz[], $7::timestamptz[])
      AS d("key", "start", "end")
  )`;

/** When a run's last sample was taken. */
const RUN_LAST_SAMPLE_SQL = `(a."sampledAt" + (GREATEST(a."sampleCount", 1) - 1) * interval '${APP_EVENT_SAMPLE_SECONDS} seconds')`;

/** How many of a run's samples fall in [from, to): counted, not expanded. */
function runSamplesBetweenSql(from: string, to: string): string {
  const index = (instant: string) =>
    `CEIL(EXTRACT(EPOCH FROM (${instant} - a."sampledAt")) / ${APP_EVENT_SAMPLE_SECONDS})::int`;
  return `GREATEST(0, LEAST(GREATEST(a."sampleCount", 1), ${index(to)}) - GREATEST(0, ${index(from)}))`;
}

/**
 * The Apps & URLs report for a whole team and range in one load: app and
 * website time per day, member, project and app or site, added up in the
 * database. Counts the same samples the Activity tabs' day views do — only
 * what a time entry covers, under that entry's project — without a request
 * per member per day, so neither team size nor range length multiplies the
 * work beyond the rows themselves.
 */
@Injectable()
export class AppsUrlsReportService {
  constructor(
    @InjectRepository(Membership)
    private readonly memberships: Repository<Membership>,
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly membershipsService: MembershipsService,
    private readonly organisationsService: OrganisationsService,
  ) {}

  async build(
    organisationId: string,
    callerUserId: string,
    query: AppsUrlsReportQuery,
  ): Promise<AppsUrlsReportItem[]> {
    const dateKeys = listDateKeys(query.from, query.to);
    const members = await this.resolveMembers(
      organisationId,
      callerUserId,
      query,
    );
    if (members.length === 0) return [];

    const { timezone } =
      await this.organisationsService.getWeekCalendar(organisationId);
    const starts = dateKeys.map((key) => startOfDayInZone(key, timezone));
    const ends = dateKeys.map((key) =>
      startOfDayInZone(addDaysToKey(key, 1), timezone),
    );
    const rangeStart = starts[0];
    const rangeEnd = ends[ends.length - 1];
    const params = [
      organisationId,
      members.map((member) => member.id),
      rangeStart,
      rangeEnd,
      dateKeys,
      starts,
      ends,
    ];

    const [appRows, siteRows] = await Promise.all([
      this.dataSource.query<AppRow[]>(
        `WITH ${COVERAGE_SQL}, ${DAYS_SQL},
         pieces AS (
           SELECT d."key" AS "dateKey", a."membershipId", c."projectId", a."appName",
                  ${runSamplesBetweenSql('GREATEST(c."start", d."start")', 'LEAST(c."end", d."end")')} AS "samples"
           FROM "app_events" a
           JOIN coverage c ON c."membershipId" = a."membershipId"
             AND c."start" <= ${RUN_LAST_SAMPLE_SQL} AND c."end" > a."sampledAt"
           JOIN days d ON d."start" <= ${RUN_LAST_SAMPLE_SQL} AND d."end" > a."sampledAt"
           WHERE a."organisationId" = $1
             AND a."membershipId" = ANY($2::uuid[])
             AND a."sampledAt" >= $8 AND a."sampledAt" < $4
         )
         SELECT "dateKey", "membershipId", "projectId", "appName",
                SUM("samples")::text AS "samples"
         FROM pieces
         GROUP BY "dateKey", "membershipId", "projectId", "appName"
         HAVING SUM("samples") > 0`,
        // The index on (membershipId, sampledAt) narrows by $8, looking back
        // far enough to catch a run that began before the range.
        [...params, runLookbackStart(rangeStart)],
      ),
      this.dataSource.query<SiteRow[]>(
        `WITH ${COVERAGE_SQL}, ${DAYS_SQL}
         SELECT d."key" AS "dateKey", u."membershipId", c."projectId",
                u."host", u."browser", (u."confidence" = $8) AS "urlUnknown",
                SUM(u."activeMs")::text AS "activeMs"
         FROM "url_sessions" u
         JOIN coverage c ON c."membershipId" = u."membershipId"
           AND c."start" <= u."startedAt" AND c."end" > u."startedAt"
         JOIN days d ON d."start" <= u."startedAt" AND d."end" > u."startedAt"
         WHERE u."organisationId" = $1
           AND u."membershipId" = ANY($2::uuid[])
           AND u."startedAt" >= $3 AND u."startedAt" < $4
           -- Private sessions carry an empty url too; only their confidence
           -- tells them apart from unknown ones, which are shown.
           AND (u."url" <> '' OR u."confidence" = $8)
         GROUP BY 1, 2, 3, 4, 5, 6`,
        [...params, UrlSessionConfidence.UNKNOWN],
      ),
    ]);

    const names = new Map(members.map((member) => [member.id, member.name]));
    const items = new Map<string, AppsUrlsReportItem>();
    const add = (
      row: Pick<AppRow, 'dateKey' | 'membershipId' | 'projectId'>,
      kind: AppsUrlsReportItem['kind'],
      label: string,
      seconds: number,
    ) => {
      const key = [
        row.dateKey,
        row.membershipId,
        row.projectId ?? '',
        kind,
        label,
      ].join('|');
      const item = items.get(key);
      if (item) {
        item.seconds += seconds;
        return;
      }
      items.set(key, {
        dateKey: row.dateKey,
        membershipId: row.membershipId,
        memberName: names.get(row.membershipId) ?? '',
        projectId: row.projectId,
        kind,
        label,
        seconds,
      });
    };
    for (const row of appRows) {
      add(
        row,
        'app',
        row.appName,
        Number(row.samples) * APP_EVENT_SAMPLE_SECONDS,
      );
    }
    for (const row of siteRows) {
      add(
        row,
        'site',
        row.urlUnknown ? unknownWebsiteLabel(row.browser) : row.host,
        Number(row.activeMs) / 1000,
      );
    }
    return [...items.values()];
  }

  /**
   * Whose activity the report covers. "all" is everyone the caller may see
   * (an admin anyone, a manager their teams), narrowed by the member and team
   * filters; anyone else gets their own, if they may view it.
   */
  private async resolveMembers(
    organisationId: string,
    callerUserId: string,
    query: AppsUrlsReportQuery,
  ): Promise<ReportMember[]> {
    const caller = await this.memberships.findOne({
      where: {
        userId: callerUserId,
        organisationId,
        status: MembershipStatus.ACTIVE,
      },
      relations: { user: true, teamMemberships: true },
    });
    if (!caller) {
      throw new ForbiddenException(
        'You do not have the required role for this organisation.',
      );
    }

    if (
      query.scope === 'all' &&
      (caller.role === MembershipRole.ADMIN || actsAsManager(caller))
    ) {
      const listed = await this.membershipsService.listActiveForOrganisation(
        organisationId,
        callerUserId,
      );
      return listed
        .filter(
          (member) =>
            (query.memberIds.length === 0 ||
              query.memberIds.includes(member.id)) &&
            (query.teamIds.length === 0 ||
              member.teamIds.some((id) => query.teamIds.includes(id))),
        )
        .map((member) => ({
          id: member.id,
          name: member.name ?? member.email,
        }));
    }

    // Someone blocked from their own activity gets an empty report, as on
    // the Activity tabs: indistinguishable from nothing tracked.
    if (
      !(await this.organisationsService.mayViewOwnActivity(
        organisationId,
        callerUserId,
      ))
    ) {
      return [];
    }
    return [{ id: caller.id, name: caller.user.name ?? caller.user.email }];
  }
}

/** Every day from `from` to `to`, refusing a range the report won't cover. */
function listDateKeys(from: string, to: string): string[] {
  if (!isDateKey(from) || !isDateKey(to) || from > to) {
    throw new BadRequestException(
      'from and to must be dates (YYYY-MM-DD), from on or before to.',
    );
  }
  const keys: string[] = [];
  for (let key = from; key <= to; key = addDaysToKey(key, 1)) {
    keys.push(key);
    if (keys.length > APPS_URLS_MAX_DAYS) {
      throw new BadRequestException(
        `Choose a date range of ${APPS_URLS_MAX_DAYS} days or fewer.`,
      );
    }
  }
  return keys;
}

/** A real calendar date, not just the right shape ("2026-02-30" isn't). */
function isDateKey(value: string): boolean {
  return DATE_PATTERN.test(value) && addDaysToKey(value, 0) === value;
}
