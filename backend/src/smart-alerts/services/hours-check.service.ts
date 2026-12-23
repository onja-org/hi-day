import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, IsNull, Repository } from 'typeorm';
import { isValidTimezone } from '../../common/timezone.util';
import { MembershipRole } from '../../database/entities/membership-role.enum';
import { MembershipStatus } from '../../database/entities/membership-status.enum';
import { Membership } from '../../database/entities/membership.entity';
import { Organisation } from '../../database/entities/organisation.entity';
import { SmartAlertCheck } from '../../database/entities/smart-alert-check.entity';
import { SmartAlertFlag } from '../../database/entities/smart-alert-flag.entity';
import { DEFAULT_WORK_TIME_LIMITS } from '../../organisations/work-time-limits';
import { DEFAULT_WORKING_HOURS_PER_DAY } from '../../organisations/working-hours-policy';
import {
  dueSummaryPeriods,
  rangeInstants,
  type DueSummaryPeriod,
} from '../../summary-emails/summary-period.util';
import { memberPeriodStats } from '../../summary-emails/summary-stats.util';
import { TimeEntriesService } from '../../time-entries/services/time-entries.service';
import {
  activeHoursAlerts,
  expectedHoursOf,
  expectedSecondsFor,
  hoursFlags,
  isWatched,
  type HoursCheckMember,
} from '../hours-check.util';
import { SmartAlertsService } from './smart-alerts.service';

/** An hour before the 07:00 alert email, so its flags are ready. Late
 * enough that last night's entries have been split at midnight. */
export const HOURS_CHECK_HOUR = 6;

const CHECK_KIND = 'hours';
const DEFAULT_TIMEZONE = 'UTC';

export type NewSmartAlertFlag = Omit<
  SmartAlertFlag,
  'id' | 'createdAt' | 'organisation' | 'membership'
>;

interface OrganisationWorkSettings {
  timezone?: string;
  weekStartsOn?: 'sunday' | 'monday';
  expectedWorkDays?: number[];
  expectedWeeklyHours?: number | null;
  workingHoursPerDay?: number;
}

/**
 * Flags people who worked much less or more than expected, once each day
 * or week is over. Each Organisation's day and week is checked once; the
 * flags wait for the morning alert email.
 */
@Injectable()
export class HoursCheckService {
  private readonly logger = new Logger(HoursCheckService.name);
  private running = false;

  constructor(
    @InjectRepository(Organisation)
    private readonly organisations: Repository<Organisation>,
    @InjectRepository(Membership)
    private readonly memberships: Repository<Membership>,
    @InjectRepository(SmartAlertCheck)
    private readonly checks: Repository<SmartAlertCheck>,
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly smartAlertsService: SmartAlertsService,
    private readonly timeEntriesService: TimeEntriesService,
  ) {}

  // waitForCompletion: never overlaps its last run, and lets a shutdown wait
  // for it (see CronShutdownService).
  @Cron(CronExpression.EVERY_10_MINUTES, {
    name: 'smart-alert-hours-check',
    waitForCompletion: true,
  })
  async runDueChecks(now: Date = new Date()): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const organisations = await this.organisations.find({
        where: { suspendedAt: IsNull() },
      });
      for (const organisation of organisations) {
        try {
          await this.runOrganisation(organisation, now);
        } catch (error) {
          // One broken Organisation must not stop the rest.
          this.logger.error(
            `Hours check for organisation ${organisation.id} crashed: ${(error as Error).message}`,
          );
        }
      }
    } finally {
      this.running = false;
    }
  }

  /** Checks whichever of yesterday and last week is due and not yet done.
   * Returns the flags it added. */
  async runOrganisation(
    organisation: Organisation,
    now: Date,
  ): Promise<NewSmartAlertFlag[]> {
    const settings = (organisation.settings ?? {}) as OrganisationWorkSettings;
    const zone =
      settings.timezone && isValidTimezone(settings.timezone)
        ? settings.timezone
        : DEFAULT_TIMEZONE;
    const due = dueSummaryPeriods(
      now,
      zone,
      settings.weekStartsOn === 'sunday' ? 'sunday' : 'monday',
      HOURS_CHECK_HOUR,
    );

    const added: NewSmartAlertFlag[] = [];
    for (const period of due) {
      const done = await this.checks.exists({
        where: {
          organisationId: organisation.id,
          kind: CHECK_KIND,
          period: period.period,
          periodStart: period.range.fromKey,
        },
      });
      if (done) continue;
      added.push(
        ...(await this.checkPeriod(organisation, settings, zone, period)),
      );
    }
    return added;
  }

  private async checkPeriod(
    organisation: Organisation,
    settings: OrganisationWorkSettings,
    zone: string,
    due: DueSummaryPeriod,
  ): Promise<NewSmartAlertFlag[]> {
    const period = due.period;
    const periodStartKey = due.range.fromKey;
    const { from, to } = rangeInstants(due.range, zone);
    const alertSettings = await this.smartAlertsService.settingsFor(
      organisation.id,
      from,
    );

    const members: HoursCheckMember[] = [];
    if (activeHoursAlerts(alertSettings, period).length > 0) {
      const memberships = await this.memberships.find({
        where: {
          organisationId: organisation.id,
          status: MembershipStatus.ACTIVE,
        },
        relations: { teamMemberships: true },
      });
      const organisationHours = {
        expectedWorkDays:
          settings.expectedWorkDays ??
          DEFAULT_WORK_TIME_LIMITS.expectedWorkDays,
        hoursPerDay:
          settings.workingHoursPerDay ?? DEFAULT_WORKING_HOURS_PER_DAY,
        expectedWeeklyHours: settings.expectedWeeklyHours ?? null,
      };

      for (const membership of memberships) {
        // Finance doesn't track time; someone who joined partway through
        // the period wasn't expected to work all of it.
        if (membership.role === MembershipRole.FINANCE) continue;
        if (membership.createdAt.getTime() > from.getTime()) continue;
        const teamIds = (membership.teamMemberships ?? []).map(
          (link) => link.teamId,
        );
        if (
          !isWatched(alertSettings, period, {
            membershipId: membership.id,
            teamIds,
          })
        ) {
          continue;
        }
        const expectedSeconds = expectedSecondsFor(
          period,
          periodStartKey,
          expectedHoursOf(membership, organisationHours),
        );
        if (expectedSeconds === null) continue;

        // As the member themself, the way their summary email counts it:
        // the same union as reports, manual time included.
        const entries = await this.timeEntriesService.listAllInRange(
          organisation.id,
          membership.userId,
          undefined,
          from,
          to,
        );
        members.push({
          membershipId: membership.id,
          teamIds,
          expectedSeconds,
          workedSeconds: memberPeriodStats(entries, due.range, zone)
            .totalSeconds,
        });
      }
    }

    const flags: NewSmartAlertFlag[] = hoursFlags(
      alertSettings,
      period,
      members,
    ).map((flag) => ({
      organisationId: organisation.id,
      membershipId: flag.membershipId,
      alert: flag.alert,
      period,
      periodStart: periodStartKey,
      expectedSeconds: flag.expectedSeconds,
      workedSeconds: flag.workedSeconds,
      details: null,
    }));

    // Flags and the "done" mark together, so a crash halfway leaves the
    // period to be checked again rather than half-flagged.
    await this.dataSource.transaction(async (manager) => {
      if (flags.length > 0) {
        await manager
          .createQueryBuilder()
          .insert()
          .into(SmartAlertFlag)
          .values(flags)
          .orIgnore()
          .execute();
      }
      await manager
        .createQueryBuilder()
        .insert()
        .into(SmartAlertCheck)
        .values({
          organisationId: organisation.id,
          kind: CHECK_KIND,
          period,
          periodStart: periodStartKey,
        })
        .orIgnore()
        .execute();
    });
    return flags;
  }
}
