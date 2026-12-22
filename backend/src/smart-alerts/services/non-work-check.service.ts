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
import {
  DEFAULT_APP_URL_TRACKING,
  type AppUrlTracking,
} from '../../organisations/app-url-tracking';
import {
  dueSummaryPeriods,
  rangeInstants,
  type DueSummaryPeriod,
} from '../../summary-emails/summary-period.util';
import { WorkClassificationService } from '../../work-classification/services/work-classification.service';
import {
  isOverNonWorkLimit,
  isWatchedForNonWork,
  nonWorkDetails,
} from '../non-work-check.util';
import {
  HOURS_CHECK_HOUR,
  type NewSmartAlertFlag,
} from './hours-check.service';
import { SmartAlertsService } from './smart-alerts.service';

const CHECK_KIND = 'non_work';
const DEFAULT_TIMEZONE = 'UTC';

interface OrganisationTrackingSettings {
  timezone?: string;
  weekStartsOn?: 'sunday' | 'monday';
  appUrlTracking?: AppUrlTracking;
}

/**
 * Flags people who spent too much of a day on non-work apps and websites,
 * once the day is over, at the same hour as the hours check. Each
 * Organisation's day is checked once; the flags wait for the morning
 * alert email.
 */
@Injectable()
export class NonWorkCheckService {
  private readonly logger = new Logger(NonWorkCheckService.name);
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
    private readonly workClassificationService: WorkClassificationService,
  ) {}

  // waitForCompletion: never overlaps its last run, and lets a shutdown wait
  // for it (see CronShutdownService).
  @Cron(CronExpression.EVERY_10_MINUTES, {
    name: 'smart-alert-non-work-check',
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
            `Non-work check for organisation ${organisation.id} crashed: ${(error as Error).message}`,
          );
        }
      }
    } finally {
      this.running = false;
    }
  }

  /** Checks yesterday if it's due and not yet done. Returns the flags it
   * added. Days only: there is no weekly non-work alert. */
  async runOrganisation(
    organisation: Organisation,
    now: Date,
  ): Promise<NewSmartAlertFlag[]> {
    const settings = (organisation.settings ??
      {}) as OrganisationTrackingSettings;
    const zone =
      settings.timezone && isValidTimezone(settings.timezone)
        ? settings.timezone
        : DEFAULT_TIMEZONE;
    const day = dueSummaryPeriods(
      now,
      zone,
      settings.weekStartsOn === 'sunday' ? 'sunday' : 'monday',
      HOURS_CHECK_HOUR,
    ).find((due) => due.period === 'daily');
    if (!day) return [];

    const done = await this.checks.exists({
      where: {
        organisationId: organisation.id,
        kind: CHECK_KIND,
        period: 'daily',
        periodStart: day.range.fromKey,
      },
    });
    if (done) return [];
    return this.checkDay(organisation, settings, zone, day);
  }

  private async checkDay(
    organisation: Organisation,
    settings: OrganisationTrackingSettings,
    zone: string,
    day: DueSummaryPeriod,
  ): Promise<NewSmartAlertFlag[]> {
    const dayKey = day.range.fromKey;
    const { from, to } = rangeInstants(day.range, zone);
    const alertSettings = await this.smartAlertsService.settingsFor(
      organisation.id,
      from,
    );

    const flags: NewSmartAlertFlag[] = [];
    if (alertSettings.nonWork.enabled) {
      const memberships = await this.memberships.find({
        where: {
          organisationId: organisation.id,
          status: MembershipStatus.ACTIVE,
        },
        relations: { teamMemberships: true },
      });
      const organisationTracking =
        settings.appUrlTracking ?? DEFAULT_APP_URL_TRACKING;

      for (const membership of memberships) {
        // Finance doesn't track time; someone who joined partway through
        // the day isn't checked until a full one, as with hours; and with
        // app and URL tracking off there is nothing to go on.
        if (membership.role === MembershipRole.FINANCE) continue;
        if (membership.createdAt.getTime() > from.getTime()) continue;
        if ((membership.appUrlTracking ?? organisationTracking) === 'off') {
          continue;
        }
        const teamIds = (membership.teamMemberships ?? []).map(
          (link) => link.teamId,
        );
        if (
          !isWatchedForNonWork(alertSettings, {
            membershipId: membership.id,
            teamIds,
          })
        ) {
          continue;
        }

        // The Performance page's split, read with today's labels.
        const { split, nonCoreItems } =
          await this.workClassificationService.nonCoreForMember(
            organisation.id,
            membership.id,
            from,
            to,
          );
        const details = nonWorkDetails(split, nonCoreItems);
        if (!isOverNonWorkLimit(alertSettings.nonWork, details)) continue;
        flags.push({
          organisationId: organisation.id,
          membershipId: membership.id,
          alert: 'non_work',
          period: 'daily',
          periodStart: dayKey,
          expectedSeconds: null,
          workedSeconds: null,
          details,
        });
      }
    }

    // Flags and the "done" mark together, so a crash halfway leaves the
    // day to be checked again rather than half-flagged.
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
          period: 'daily',
          periodStart: dayKey,
        })
        .orIgnore()
        .execute();
    });
    return flags;
  }
}
