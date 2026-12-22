import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, IsNull, Not, Repository } from 'typeorm';
import { AuditLogService } from '../../audit-log/services/audit-log.service';
import {
  buildAppsUrlsCsv,
  buildAppsUrlsPdf,
  buildAppsUrlsTable,
} from '../../common/apps-urls-file.util';
import type {
  AppsUrlsGrouping,
  AppsUrlsItem,
} from '../../common/apps-urls-file.util';
import {
  buildDailyTotalsCsv,
  buildDailyTotalsPdf,
  buildDailyTotalsTable,
} from '../../common/daily-totals-file.util';
import {
  buildManualTimeEditsCsv,
  buildManualTimeEditsPdf,
  buildManualTimeEditsTable,
} from '../../common/manual-time-edits-file.util';
import { buildReportCsv, buildReportPdf } from '../../common/report-file.util';
import { resolveReportDateRange } from '../../common/report-date-range.util';
import type { ReportDatePreset } from '../../common/report-date-range.util';
import { isScheduleDue } from '../../common/report-schedule.util';
import { isValidTimezone } from '../../common/timezone.util';
import { zonedParts } from '../../common/zoned-time.util';
import { MembershipRole } from '../../database/entities/membership-role.enum';
import { Membership } from '../../database/entities/membership.entity';
import { actsAsManager } from '../../common/manager-scope.util';
import { MembershipStatus } from '../../database/entities/membership-status.enum';
import { resolveProjectsEnabled } from '../../organisations/projects-setting';
import { Project } from '../../database/entities/project.entity';
import { SavedReport } from '../../database/entities/saved-report.entity';
import { EmailService } from '../../email/services/email.service';
import { MembershipsService } from '../../members/services/memberships.service';
import { AppsUrlsReportService } from '../../reports/services/apps-urls-report.service';
import { ManualTimeEditsService } from '../../reports/services/manual-time-edits.service';
import { TimeEntriesService } from '../../time-entries/services/time-entries.service';
import type { TimeEntryListItem } from '../../time-entries/services/time-entries.service';

const DEFAULT_TIMEZONE = 'UTC';
/** Whose report may widen past themselves — an admin, or whoever manages
 * a team. */
function canSeeAnyone(membership: Membership): boolean {
  return membership.role === MembershipRole.ADMIN || actsAsManager(membership);
}

export type ScheduledRunOutcome = 'sent' | 'skipped' | 'failed';

/** "Weekly Report!" → "weekly-report", for a file name. */
function slugify(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return slug || 'report';
}

function dayKey(date: Date, zone: string): string {
  return zonedParts(date, zone).dateKey;
}

/**
 * Emails saved reports on their schedule. Every ten minutes it looks at each
 * scheduled report and sends the ones that are due (see `isScheduleDue`),
 * building the report as of that moment, on behalf of the member who saved
 * it — so what's in it, and whether it goes at all, follows that member's
 * *current* role and membership, not what they could see when they scheduled it.
 */
@Injectable()
export class ScheduledReportsService {
  private readonly logger = new Logger(ScheduledReportsService.name);
  // A slow run must not overlap the next tick.
  private running = false;

  constructor(
    @InjectRepository(SavedReport)
    private readonly savedReports: Repository<SavedReport>,
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly timeEntriesService: TimeEntriesService,
    private readonly membershipsService: MembershipsService,
    private readonly emailService: EmailService,
    private readonly auditLogService: AuditLogService,
    @InjectRepository(Project)
    private readonly projects: Repository<Project>,
    private readonly appsUrlsReportService: AppsUrlsReportService,
    private readonly manualTimeEditsService: ManualTimeEditsService,
  ) {}

  // waitForCompletion: never overlaps its last run, and lets a shutdown wait
  // for it (see CronShutdownService).
  @Cron(CronExpression.EVERY_10_MINUTES, {
    name: 'scheduled-reports',
    waitForCompletion: true,
  })
  async sendDueReports(now: Date = new Date()): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const scheduled = await this.savedReports.find({
        where: { schedule: Not(IsNull()), schedulePaused: false },
        relations: {
          organisation: true,
          membership: { user: true, teamMemberships: true },
        },
      });
      for (const report of scheduled) {
        try {
          await this.runOne(report, now);
        } catch (error) {
          // One broken report must not stop the rest.
          this.logger.error(
            `Scheduled report ${report.id} crashed: ${(error as Error).message}`,
          );
        }
      }
    } finally {
      this.running = false;
    }
  }

  async runOne(report: SavedReport, now: Date): Promise<ScheduledRunOutcome> {
    const { schedule, membership, organisation } = report;
    if (!schedule || report.schedulePaused) return 'skipped';

    const configured = organisation.settings?.timezone;
    const zone =
      typeof configured === 'string' && isValidTimezone(configured)
        ? configured
        : DEFAULT_TIMEZONE;
    if (!isScheduleDue(schedule, now, zone, report.lastSentOn)) {
      return 'skipped';
    }
    // Nothing goes out for a deactivated member or a suspended organisation,
    // and it isn't marked sent, so it resumes if they come back.
    if (
      membership.status !== MembershipStatus.ACTIVE ||
      organisation.suspendedAt
    ) {
      return 'skipped';
    }

    // Claim today before doing the work, so a second instance or an
    // overlapping run can't send the same report twice.
    const today = dayKey(now, zone);
    const claim = await this.savedReports
      .createQueryBuilder()
      .update(SavedReport)
      .set({ lastSentOn: today })
      .where('id = :id AND ("lastSentOn" IS NULL OR "lastSentOn" <> :today)', {
        id: report.id,
        today,
      })
      .execute();
    if (claim.affected !== 1) return 'skipped';

    try {
      const range = resolveReportDateRange(
        schedule.dateRange as ReportDatePreset,
        now,
        zone,
        // The same week the report shows on screen.
        organisation.settings?.weekStartsOn === 'sunday' ? 'sunday' : 'monday',
      );
      const fromKey = dayKey(range.from, zone);
      const toKey = dayKey(range.to, zone);
      const title = `${report.name} — ${fromKey} to ${toKey}`;
      // Off for someone without Projects: no report names one.
      const projectsEnabled = resolveProjectsEnabled(
        organisation.settings?.projectsEnabled as boolean | undefined,
        membership.projectsEnabled,
      );
      let content: Buffer;
      if (report.reportType === 'apps-and-urls') {
        content = await this.buildAppsUrlsContent(
          report,
          schedule.fileType,
          title,
          fromKey,
          toKey,
          projectsEnabled,
        );
      } else if (report.reportType === 'manual-time-edits') {
        content = await this.buildManualTimeEditsContent(
          report,
          schedule.fileType,
          title,
          range,
          zone,
          projectsEnabled,
        );
      } else {
        content = this.buildContent(
          report.reportType,
          schedule.fileType,
          title,
          await this.collectEntries(report, range),
          fromKey,
          toKey,
          zone,
          projectsEnabled,
        );
      }

      const sent = await this.emailService.sendReportEmail({
        to: schedule.emails,
        subject: `Scheduled report: ${report.name}`,
        message: schedule.message,
        senderName: membership.user.name ?? membership.user.email,
        senderEmail: membership.user.email,
        organisationName: organisation.name,
        attachment: {
          filename: `${slugify(report.name)}-${dayKey(range.from, zone)}-to-${dayKey(range.to, zone)}.${schedule.fileType}`,
          content,
        },
      });
      if (!sent) throw new Error('The email provider rejected the message.');

      await this.savedReports.update(
        { id: report.id },
        { lastSentAt: now, lastError: null },
      );
      await this.dataSource.transaction(async (manager) => {
        await this.auditLogService.record(manager, {
          action: 'report.sent',
          organisationId: report.organisationId,
          actorUserId: membership.userId,
          metadata: {
            savedReportId: report.id,
            scheduled: true,
            fileType: schedule.fileType,
            recipientCount: schedule.emails.length,
          },
        });
      });
      return 'sent';
    } catch (error) {
      const message = (error as Error).message.slice(0, 500);
      this.logger.error(`Scheduled report ${report.id} failed: ${message}`);
      await this.savedReports.update({ id: report.id }, { lastError: message });
      return 'failed';
    }
  }

  /**
   * The Apps & URLs report, as the report page shows it: app and website
   * time for each day in the range — the owner's own, or on "all" everyone
   * the filters leave in — in the chosen projects.
   */
  private async buildAppsUrlsContent(
    report: SavedReport,
    fileType: 'pdf' | 'csv',
    title: string,
    fromKey: string,
    toKey: string,
    projectsEnabled: boolean,
  ): Promise<Buffer> {
    const { membership, organisationId } = report;
    const { filters, scope } = report.settings;

    // One load for everyone and the whole range. "all" only widens while
    // the owner is still an admin or manager, like collectEntries; the
    // service also keeps it to the members shown to them.
    const reportItems = await this.appsUrlsReportService.build(
      organisationId,
      membership.userId,
      {
        from: fromKey,
        to: toKey,
        scope: scope === 'all' && canSeeAnyone(membership) ? 'all' : 'me',
        memberIds: filters.memberIds,
        teamIds: filters.teamIds,
      },
    );

    const projects = await this.projects.find({
      where: {
        organisationId,
        ...(filters.projectIds.length > 0 && { id: In(filters.projectIds) }),
      },
      select: { id: true, name: true },
    });
    const projectName = (projectId: string | null): string =>
      projects.find((project) => project.id === projectId)?.name ??
      'No project';
    const included = (projectId: string | null): boolean =>
      filters.projectIds.length === 0 ||
      (projectId !== null && filters.projectIds.includes(projectId));

    const items: AppsUrlsItem[] = reportItems
      .filter((item) => included(item.projectId))
      .map((item) => ({
        dateKey: item.dateKey,
        projectName: projectName(item.projectId),
        memberName: item.memberName,
        label: item.label,
        seconds: item.seconds,
      }));

    const table = buildAppsUrlsTable(
      items,
      report.settings.grouping as AppsUrlsGrouping,
      projectsEnabled,
    );
    return fileType === 'csv'
      ? Buffer.from(buildAppsUrlsCsv(table), 'utf-8')
      : buildAppsUrlsPdf(title, table);
  }

  /**
   * The Manual time edits report as the page shows it. "All" only widens
   * beyond the owner's own edits while they are still an admin or manager,
   * like `collectEntries`; the report page's Action filter isn't a saved
   * setting, so every action is included.
   */
  private async buildManualTimeEditsContent(
    report: SavedReport,
    fileType: 'pdf' | 'csv',
    title: string,
    range: { from: Date; to: Date },
    zone: string,
    projectsEnabled: boolean,
  ): Promise<Buffer> {
    const { membership, organisationId } = report;
    const { filters, scope } = report.settings;
    const edits = await this.manualTimeEditsService.list(
      organisationId,
      membership.userId,
      scope === 'all' && canSeeAnyone(membership) ? 'all' : 'me',
      range.from,
      range.to,
    );
    const table = buildManualTimeEditsTable(
      edits.filter(
        (edit) =>
          (filters.memberIds.length === 0 ||
            (edit.membershipId !== null &&
              filters.memberIds.includes(edit.membershipId))) &&
          (filters.projectIds.length === 0 ||
            (edit.projectId !== null &&
              filters.projectIds.includes(edit.projectId))),
      ),
      zone,
      projectsEnabled,
    );
    return fileType === 'csv'
      ? Buffer.from(buildManualTimeEditsCsv(table), 'utf-8')
      : buildManualTimeEditsPdf(title, table);
  }

  private buildContent(
    reportType: string,
    fileType: 'pdf' | 'csv',
    title: string,
    entries: TimeEntryListItem[],
    fromKey: string,
    toKey: string,
    zone: string,
    projectsEnabled: boolean,
  ): Buffer {
    if (reportType === 'daily-totals') {
      const table = buildDailyTotalsTable(entries, fromKey, toKey, zone);
      return fileType === 'csv'
        ? Buffer.from(buildDailyTotalsCsv(table), 'utf-8')
        : buildDailyTotalsPdf(title, table);
    }
    // Time and activity and Work sessions both list each session as a row.
    return fileType === 'csv'
      ? Buffer.from(buildReportCsv(entries, zone, projectsEnabled), 'utf-8')
      : buildReportPdf(title, entries, zone, projectsEnabled);
  }

  /**
   * The entries the saved settings describe. "All" only widens beyond the
   * owner's own time while they are still an admin or manager, and then only
   * to the members the member list shows *them* — the same scoping the
   * report page uses.
   */
  private async collectEntries(
    report: SavedReport,
    range: { from: Date; to: Date },
  ): Promise<TimeEntryListItem[]> {
    const { membership, organisationId } = report;
    const { filters, scope } = report.settings;
    const userId = membership.userId;
    let entries: TimeEntryListItem[] = [];

    if (scope === 'all' && canSeeAnyone(membership)) {
      const members = await this.membershipsService.listActiveForOrganisation(
        organisationId,
        userId,
      );
      const included = members.filter(
        (member) =>
          (filters.memberIds.length === 0 ||
            filters.memberIds.includes(member.id)) &&
          (filters.teamIds.length === 0 ||
            member.teamIds.some((id) => filters.teamIds.includes(id))),
      );
      for (const member of included) {
        entries.push(
          ...(await this.timeEntriesService.listAllInRange(
            organisationId,
            userId,
            member.id,
            range.from,
            range.to,
          )),
        );
      }
    } else {
      const ownTeamIds = membership.teamMemberships.map((team) => team.teamId);
      const onChosenTeam =
        filters.teamIds.length === 0 ||
        ownTeamIds.some((id) => filters.teamIds.includes(id));
      if (onChosenTeam) {
        entries = await this.timeEntriesService.listAllInRange(
          organisationId,
          userId,
          undefined,
          range.from,
          range.to,
        );
      }
    }

    return entries
      .filter(
        (entry) =>
          filters.projectIds.length === 0 ||
          (entry.projectId !== null &&
            filters.projectIds.includes(entry.projectId)),
      )
      .sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime());
  }
}
