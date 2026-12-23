import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, In, Repository } from 'typeorm';
import { AuditLogService } from '../../audit-log/services/audit-log.service';
import {
  ENTITLEMENTS,
  type Entitlements,
} from '../../entitlements/entitlements';
import { Membership } from '../../database/entities/membership.entity';
import { actsAsManager } from '../../common/manager-scope.util';
import { MembershipRole } from '../../database/entities/membership-role.enum';
import { MembershipStatus } from '../../database/entities/membership-status.enum';
import { Organisation } from '../../database/entities/organisation.entity';
import { OrganisationRegion } from '../../database/entities/organisation-region.enum';
import { Team } from '../../database/entities/team.entity';
import { TimesheetReason } from '../../database/entities/timesheet-reason.entity';
import { TimeEntriesService } from '../../time-entries/services/time-entries.service';
import { UpdateOrganisationDto } from '../dto/update-organisation.dto';
import { AllowedApps, DEFAULT_ALLOWED_APPS } from '../allowed-apps';
import { DEFAULT_WORK_TIME_LIMITS } from '../work-time-limits';
import type { WorkTimeLimits } from '../work-time-limits';
import { AppUrlTracking, DEFAULT_APP_URL_TRACKING } from '../app-url-tracking';
import {
  CaptureSettings,
  DEFAULT_CAPTURE_SETTINGS,
  resolveActivityTrackingEnabled,
  resolveCanViewOwnActivity,
} from '../capture-settings';
import { DEFAULT_WEEK_START } from '../company-profile';
import { DEFAULT_WORKING_HOURS_PER_DAY } from '../working-hours-policy';
import {
  DEFAULT_REMINDER_DELIVERY,
  DEFAULT_REMINDER_INTERVAL_MINUTES,
} from '../tracking-reminders';
import type {
  TrackingReminderDelivery,
  TrackingReminderSettings,
} from '../tracking-reminders';
import {
  DEFAULT_PROJECTS_ENABLED,
  resolveProjectsEnabled,
} from '../projects-setting';
import type { Industry, WeekStart } from '../company-profile';
import { DEFAULT_IDLE_POLICY, IdleHandling, IdlePolicy } from '../idle-policy';
import {
  DEFAULT_TIMESHEET_MANAGERS_APPROVE_OWN,
  DEFAULT_TIMESHEET_MODIFY_TIME,
  DEFAULT_TIMESHEET_REASONS,
  DEFAULT_TIMESHEET_REQUIRE_APPROVAL,
  DEFAULT_TIMESHEET_REQUIRE_REASON,
  TimesheetModifyTime,
} from '../timesheet-settings';
import { generateSlug } from '../slug.util';
import { resolveSummaryFrequency } from '../summary-emails';
import type { SummaryFrequency } from '../summary-emails';
import {
  DEFAULT_WORKING_HOURS_POLICY,
  WorkingHoursPolicy,
} from '../working-hours-policy';

const DEFAULT_TIMEZONE = 'UTC';
const DEFAULT_CURRENCY = 'USD';
const DEFAULT_TEAM_NAME = 'General';

export interface CreateOrganisationInput {
  name: string;
  address?: string | null;
  website?: string | null;
  /** The founder's own zone; `DEFAULT_TIMEZONE` when none was reported. */
  timezone?: string | null;
}

export interface OrganisationProfile {
  id: number;
  name: string;
  address: string | null;
  industry: Industry | null;
  taxId: string | null;
  website: string | null;
  /** Null when nobody has set one — the owner's address answers instead. */
  billingEmail: string | null;
  /**
   * The owner's own address, shown as the fallback wherever `billingEmail`
   * is empty. Read-only: it follows whoever holds the Organisation, and
   * changing where billing mail goes is what `billingEmail` is for.
   */
  ownerEmail: string | null;
  role: MembershipRole;
  /** Whether this caller may see anyone else's data — an admin, or whoever
   * manages a team. The resolved answer, since `role` alone no longer
   * settles it (see CONTEXT.md's Team-scoping). */
  canViewOthers: boolean;
  idleHandling: IdleHandling;
  idleThresholdMinutes: number;
  windowTrackingEnabled: boolean;
  /** The organisation-wide "Record activity" default, whatever the caller's
   * own override is — what the Record activity settings toggle shows. */
  activityTrackingEnabled: boolean;
  appUrlTracking: AppUrlTracking;
  allowedApps: AllowedApps;
  /** The Organisation's default: may members delete their own screenshots. */
  membersCanDeleteScreenshots: boolean;
  /** Resolved for *the caller* — their override, else the default. Admins
   * may always delete, so this is true for them regardless. */
  canDeleteOwnScreenshots: boolean;
  /** The Organisation's default: may members see their own tracked activity
   * — what the settings toggle shows. `null` means nobody has set it, so the
   * built-in default applies. Reporting the resolved boolean instead made an
   * untouched organisation look identical to one deliberately set `true`. */
  membersCanViewOwnActivity: boolean | null;
  /** Resolved for *the caller* — their override, else the org default.
   * Admins and team managers always see their own, so this is true for them
   * regardless. When false, the caller's own Activity surfaces are hidden. */
  canViewOwnActivity: boolean;
  workTimeLimits: WorkTimeLimits;
  trackingReminders: {
    intervalMinutes: number;
    delivery: TrackingReminderDelivery;
  };
  timesheetModifyTime: TimesheetModifyTime;
  /** The Modify time setting resolved for the caller, so the UI doesn't
   * combine override and default itself. Gates every role, admins too. */
  canModifyTime: boolean;
  timesheetRequireApproval: boolean;
  timesheetManagersApproveOwn: boolean;
  timesheetRequireReason: boolean;
  /** Phone location stamps at start and stop (ADR-0042). */
  locationTracking: boolean;
  screenshotsEnabled: boolean;
  screenshotFrequencySeconds: number;
  screenshotRetentionDays: number;
  workingHoursPerDay: number;
  /** Falls back to UTC, the value every Organisation was created with. */
  timezone: string;
  weekStartsOn: WeekStart;
  /** The Organisation's summary email defaults — what Settings ›
   * Notifications shows, not anyone's own override. */
  personalSummaryEmails: SummaryFrequency;
  teamSummaryEmails: SummaryFrequency;
  /** Whether *this person* tracks time against Projects: their own override,
   * else the organisation default. Off unless an admin enabled it. */
  projectsEnabled: boolean;
  /** The organisation-wide default, whatever this person's own override is —
   * what the Projects settings toggle shows. */
  projectsDefaultEnabled: boolean;
  /** Whether the Project and Task pages are worth showing: `projectsEnabled`,
   * or an admin/manager running Projects that others have been switched on
   * for. */
  projectsManageable: boolean;
  userId: string;
  /** Only the owner may start or cancel account deletion. */
  isOwner: boolean;
  /** ISO timestamps; all `null` for a normal active organisation. */
  deletionScheduledFor: string | null;
  suspendedAt: string | null;
  purgeAt: string | null;
}

interface OrganisationSettings {
  address?: string | null;
  industry?: Industry | null;
  taxId?: string | null;
  website?: string | null;
  weekStartsOn?: WeekStart;
  projectsEnabled?: boolean;
  idleHandling?: IdleHandling;
  idleThresholdMinutes?: number;
  windowTrackingEnabled?: boolean;
  activityTrackingEnabled?: boolean;
  appUrlTracking?: AppUrlTracking;
  allowedApps?: AllowedApps;
  membersCanDeleteScreenshots?: boolean;
  membersCanViewOwnActivity?: boolean;
  expectedWorkDays?: number[];
  trackingDisabledDays?: number[];
  expectedWeeklyHours?: number | null;
  weeklyLimitHours?: number | null;
  dailyLimitHours?: number | null;
  reminderIntervalMinutes?: number;
  reminderDelivery?: TrackingReminderDelivery;
  timesheetModifyTime?: TimesheetModifyTime;
  timesheetRequireApproval?: boolean;
  timesheetManagersApproveOwn?: boolean;
  timesheetRequireReason?: boolean;
  locationTracking?: boolean;
  screenshotsEnabled?: boolean;
  screenshotFrequencySeconds?: number;
  screenshotRetentionDays?: number;
  workingHoursPerDay?: number;
  timezone?: string;
  personalSummaryEmails?: SummaryFrequency;
  teamSummaryEmails?: SummaryFrequency;
}

export interface TeamOverviewMember {
  membershipId: string;
  userId: string;
  name: string | null;
  email: string;
  isManager: boolean;
  role: MembershipRole;
  /** Per-member override of "Members can see their own activity"; `null`
   * inherits. Mirrors the team detail endpoint so both feed the same row. */
  canViewOwnActivity: boolean | null;
}

export interface TeamOverview {
  id: string;
  name: string;
  members: TeamOverviewMember[];
  projectCount: number;
}

@Injectable()
export class OrganisationsService {
  constructor(
    @InjectRepository(Organisation)
    private readonly organisations: Repository<Organisation>,
    @InjectRepository(Membership)
    private readonly memberships: Repository<Membership>,
    @InjectRepository(Team)
    private readonly teams: Repository<Team>,
    private readonly auditLogService: AuditLogService,
    private readonly timeEntriesService: TimeEntriesService,
    @Inject(ENTITLEMENTS)
    private readonly entitlements: Entitlements,
  ) {}

  async createForUser(
    manager: EntityManager,
    userId: string,
    input: CreateOrganisationInput,
  ): Promise<Organisation> {
    const organisation = await manager.save(
      manager.create(Organisation, {
        name: input.name,
        slug: generateSlug(input.name),
        region: OrganisationRegion.US,
        ownerUserId: userId,
        settings: {
          timezone: input.timezone ?? DEFAULT_TIMEZONE,
          currency: DEFAULT_CURRENCY,
          address: input.address ?? null,
          website: input.website ?? null,
        },
      }),
    );

    await manager.save(
      manager.create(Team, {
        name: DEFAULT_TEAM_NAME,
        organisationId: organisation.id,
      }),
    );

    // Same transaction as the Organisation itself, so the Reasons picker is
    // never empty for an org that exists.
    await manager.save(
      DEFAULT_TIMESHEET_REASONS.map((label) =>
        manager.create(TimesheetReason, {
          organisationId: organisation.id,
          label,
        }),
      ),
    );

    // The founding admin gets no `team_memberships` row — admins see every
    // team in the Organisation by role, not by team membership.
    await manager.save(
      manager.create(Membership, {
        userId,
        organisationId: organisation.id,
        role: MembershipRole.ADMIN,
      }),
    );

    // Signup asks for no card, so every new Organisation on Hi Day Cloud
    // starts its 14-day trial here rather than anyone choosing to — same
    // transaction, so an Organisation never exists without one (see
    // CONTEXT.md's Trial entry). A self-hosted install starts none: this is
    // the no-op half of Entitlements, not a branch in this service.
    await this.entitlements.startTrial(manager, organisation.id);

    await this.auditLogService.record(manager, {
      action: 'organisation.created',
      organisationId: organisation.id,
      actorUserId: userId,
    });

    return organisation;
  }

  async findCurrentForUser(userId: string): Promise<OrganisationProfile> {
    // Someone in two Organisations lands in one that still works, rather
    // than one being deleted under them (ADR-0023).
    const membership = await this.memberships.findOne({
      where: { userId, status: MembershipStatus.ACTIVE },
      // `owner` for the billing email's fallback — the Billing page says
      // which of the two addresses receipts actually reach.
      relations: { organisation: { owner: true }, teamMemberships: true },
      order: {
        organisation: { suspendedAt: { direction: 'ASC', nulls: 'FIRST' } },
      },
    });

    if (!membership) {
      throw new NotFoundException('No organisation found for this user.');
    }

    return this.toProfile(
      membership.organisation,
      membership.role,
      userId,
      membership.role === MembershipRole.ADMIN || actsAsManager(membership),
      membership.timesheetModifyTime,
      membership.canDeleteScreenshots,
      membership.canViewOwnActivity,
      await this.projectsContext(
        membership.organisationId,
        membership.projectsEnabled,
      ),
    );
  }

  /** What `toProfile` needs beyond the organisation to answer the Projects
   * questions for one person. */
  private async projectsContext(
    organisationId: string,
    override: boolean | null,
  ): Promise<{ override: boolean | null; anySwitchedOn: boolean }> {
    const switchedOn = await this.memberships.count({
      where: {
        organisationId,
        status: MembershipStatus.ACTIVE,
        projectsEnabled: true,
      },
    });
    return { override: override ?? null, anySwitchedOn: switchedOn > 0 };
  }

  /**
   * "Teams" is a personal space, same as Activity/dashboard: an admin sees
   * every team in the Organisation (they manage the whole org), but anyone
   * else only sees the team(s) they themselves belong to, via
   * `Membership.teamMemberships`. This also governs which teams a manager's
   * invite-form UI offers for a new invite (not backend-enforced today —
   * see docs/adr/0008).
   */
  /**
   * Every team the caller can see, with its roster and how many projects
   * it's assigned to — enough for the Teams page's avatar/count columns.
   * Visibility matches TeamViewGuard: an admin sees every team, anyone else
   * only the teams they belong to, so no roster is exposed here that the
   * caller couldn't already open on that team's own page.
   */
  async listTeams(
    organisationId: string,
    callerUserId: string,
  ): Promise<TeamOverview[]> {
    const caller = await this.memberships.findOne({
      where: {
        userId: callerUserId,
        organisationId,
        status: MembershipStatus.ACTIVE,
      },
      relations: { teamMemberships: true },
    });

    if (!caller) {
      throw new NotFoundException('Membership not found.');
    }

    let teamIdFilter: string[] | undefined;
    if (caller.role !== MembershipRole.ADMIN) {
      teamIdFilter = caller.teamMemberships.map(
        (teamMembership) => teamMembership.teamId,
      );

      if (teamIdFilter.length === 0) {
        return [];
      }
    }

    const teams = await this.teams.find({
      where: teamIdFilter
        ? { id: In(teamIdFilter), organisationId }
        : { organisationId },
      relations: {
        teamMemberships: { membership: { user: true } },
        projectTeams: true,
      },
      order: { name: 'ASC' },
    });

    return teams.map((team) => ({
      id: team.id,
      name: team.name,
      members: (team.teamMemberships ?? []).map((teamMembership) => ({
        membershipId: teamMembership.membershipId,
        userId: teamMembership.membership.userId,
        name: teamMembership.membership.user.name,
        email: teamMembership.membership.user.email,
        isManager: teamMembership.isManager,
        role: teamMembership.membership.role,
        canViewOwnActivity:
          teamMembership.membership.canViewOwnActivity ?? null,
      })),
      projectCount: (team.projectTeams ?? []).length,
    }));
  }

  /**
   * Authorization (does the caller hold the required role in this
   * Organisation) is enforced upstream by RoleGuard/@RequireRole on the
   * route — reaching this method already implies the caller is an admin.
   */
  async updateProfile(
    organisationId: string,
    userId: string,
    dto: UpdateOrganisationDto,
  ): Promise<OrganisationProfile> {
    const organisation = await this.organisations.findOneOrFail({
      where: { id: organisationId },
      // `owner` for the billing email's fallback, same as the read above.
      relations: { owner: true },
    });

    if (dto.name !== undefined) {
      organisation.name = dto.name;
    }
    // A real column rather than a `settings` key: this one is read to decide
    // where mail goes, and `settings` is a jsonb blob nothing can query.
    if (dto.billingEmail !== undefined) {
      organisation.billingEmail =
        (dto.billingEmail ?? '').trim().toLowerCase() || null;
    }
    const wasTrackingLocation =
      (organisation.settings as OrganisationSettings | null)
        ?.locationTracking ?? DEFAULT_CAPTURE_SETTINGS.locationTracking;
    const wasRecordingActivity = resolveActivityTrackingEnabled(
      (organisation.settings as OrganisationSettings | null)
        ?.activityTrackingEnabled,
      null,
    );
    organisation.settings = {
      ...organisation.settings,
      // `||`, not `??`: '' means cleared, and storing it would read back
      // as "set, but blank".
      // `null` clears too — `@IsOptional` lets it through validation.
      ...(dto.address !== undefined
        ? { address: (dto.address ?? '').trim() || null }
        : {}),
      ...(dto.industry !== undefined ? { industry: dto.industry || null } : {}),
      ...(dto.taxId !== undefined
        ? { taxId: (dto.taxId ?? '').trim() || null }
        : {}),
      ...(dto.website !== undefined
        ? { website: (dto.website ?? '').trim() || null }
        : {}),
      ...(dto.weekStartsOn !== undefined
        ? { weekStartsOn: dto.weekStartsOn }
        : {}),
      ...(dto.projectsEnabled !== undefined
        ? { projectsEnabled: dto.projectsEnabled }
        : {}),
      ...(dto.idleHandling !== undefined
        ? { idleHandling: dto.idleHandling }
        : {}),
      ...(dto.idleThresholdMinutes !== undefined
        ? { idleThresholdMinutes: dto.idleThresholdMinutes }
        : {}),
      ...(dto.windowTrackingEnabled !== undefined
        ? { windowTrackingEnabled: dto.windowTrackingEnabled }
        : {}),
      ...(dto.activityTrackingEnabled !== undefined
        ? { activityTrackingEnabled: dto.activityTrackingEnabled }
        : {}),
      ...(dto.appUrlTracking !== undefined
        ? { appUrlTracking: dto.appUrlTracking }
        : {}),
      ...(dto.allowedApps !== undefined
        ? { allowedApps: dto.allowedApps }
        : {}),
      ...(dto.membersCanDeleteScreenshots !== undefined
        ? { membersCanDeleteScreenshots: dto.membersCanDeleteScreenshots }
        : {}),
      ...(dto.membersCanViewOwnActivity !== undefined
        ? { membersCanViewOwnActivity: dto.membersCanViewOwnActivity }
        : {}),
      ...(dto.expectedWorkDays !== undefined
        ? { expectedWorkDays: dto.expectedWorkDays }
        : {}),
      ...(dto.trackingDisabledDays !== undefined
        ? { trackingDisabledDays: dto.trackingDisabledDays }
        : {}),
      // `null` is meaningful for all three — "removed" for the target,
      // "no limit" for the two ceilings — so they are stored as given.
      ...(dto.expectedWeeklyHours !== undefined
        ? { expectedWeeklyHours: dto.expectedWeeklyHours }
        : {}),
      ...(dto.weeklyLimitHours !== undefined
        ? { weeklyLimitHours: dto.weeklyLimitHours }
        : {}),
      ...(dto.reminderIntervalMinutes !== undefined
        ? { reminderIntervalMinutes: dto.reminderIntervalMinutes }
        : {}),
      ...(dto.reminderDelivery !== undefined
        ? { reminderDelivery: dto.reminderDelivery }
        : {}),
      ...(dto.dailyLimitHours !== undefined
        ? { dailyLimitHours: dto.dailyLimitHours }
        : {}),
      ...(dto.timesheetModifyTime !== undefined
        ? { timesheetModifyTime: dto.timesheetModifyTime }
        : {}),
      ...(dto.timesheetRequireApproval !== undefined
        ? { timesheetRequireApproval: dto.timesheetRequireApproval }
        : {}),
      ...(dto.timesheetManagersApproveOwn !== undefined
        ? { timesheetManagersApproveOwn: dto.timesheetManagersApproveOwn }
        : {}),
      ...(dto.timesheetRequireReason !== undefined
        ? { timesheetRequireReason: dto.timesheetRequireReason }
        : {}),
      ...(dto.locationTracking !== undefined
        ? { locationTracking: dto.locationTracking }
        : {}),
      ...(dto.screenshotsEnabled !== undefined
        ? { screenshotsEnabled: dto.screenshotsEnabled }
        : {}),
      ...(dto.screenshotFrequencySeconds !== undefined
        ? { screenshotFrequencySeconds: dto.screenshotFrequencySeconds }
        : {}),
      ...(dto.screenshotRetentionDays !== undefined
        ? { screenshotRetentionDays: dto.screenshotRetentionDays }
        : {}),
      ...(dto.personalSummaryEmails !== undefined
        ? { personalSummaryEmails: dto.personalSummaryEmails }
        : {}),
      ...(dto.teamSummaryEmails !== undefined
        ? { teamSummaryEmails: dto.teamSummaryEmails }
        : {}),
      ...(dto.workingHoursPerDay !== undefined
        ? { workingHoursPerDay: dto.workingHoursPerDay }
        : {}),
      ...(dto.timezone !== undefined ? { timezone: dto.timezone } : {}),
    };

    await this.organisations.save(organisation);

    // Switched off for everybody who inherits it: activity their agents
    // measured until now still counts when it arrives late.
    if (wasRecordingActivity && dto.activityTrackingEnabled === false) {
      await this.memberships
        .createQueryBuilder()
        .update(Membership)
        .set({ activityTrackingOffSince: () => 'now()' })
        .where('organisationId = :organisationId', { organisationId })
        .andWhere('"activityTrackingEnabled" IS NULL')
        .execute();
    }

    if (dto.allowedApps !== undefined) {
      await this.timeEntriesService.stopEntriesDisallowedByApps(organisationId);
    }

    // It changes what is collected about everybody in the Organisation, so
    // who turned it on or off, and when, is kept.
    if (
      dto.locationTracking !== undefined &&
      dto.locationTracking !== wasTrackingLocation
    ) {
      await this.auditLogService.record(this.organisations.manager, {
        action: dto.locationTracking
          ? 'organisation.location_tracking_enabled'
          : 'organisation.location_tracking_disabled',
        organisationId,
        actorUserId: userId,
      });
    }

    const adminMembership = await this.memberships.findOne({
      where: { userId, organisationId, status: MembershipStatus.ACTIVE },
    });
    return this.toProfile(
      organisation,
      MembershipRole.ADMIN,
      userId,
      true,
      adminMembership?.timesheetModifyTime ?? null,
      adminMembership?.canDeleteScreenshots ?? null,
      adminMembership?.canViewOwnActivity ?? null,
      await this.projectsContext(
        organisationId,
        adminMembership?.projectsEnabled ?? null,
      ),
    );
  }

  /**
   * Read by the desktop agent (via DeviceTrackingController) to decide how
   * to react to idle time — kept as its own narrow method rather than
   * making device routes depend on the full `OrganisationProfile` shape.
   */
  async getIdlePolicy(organisationId: string): Promise<IdlePolicy> {
    const organisation = await this.organisations.findOneOrFail({
      where: { id: organisationId },
    });
    const settings = organisation.settings as OrganisationSettings;

    return {
      handling: settings.idleHandling ?? DEFAULT_IDLE_POLICY.handling,
      thresholdMinutes:
        settings.idleThresholdMinutes ?? DEFAULT_IDLE_POLICY.thresholdMinutes,
      timezone: settings.timezone ?? DEFAULT_IDLE_POLICY.timezone,
    };
  }

  /**
   * What the desktop agent needs to decide whether to nudge someone who
   * has not started their timer. Tracking-disabled days are removed here
   * rather than in the agent: there is nothing to remind someone to start
   * on a day they may not track, and the agent should not re-derive
   * policy it can be handed.
   */
  /**
   * What the desktop agent needs to decide whether to nudge someone whose
   * app is open with no timer running. No schedule: the agent judges
   * presence from idle time, which beats a clock for anyone whose hours
   * are not fixed (see tracking-reminders.ts).
   */
  async getTrackingReminders(
    organisationId: string,
  ): Promise<TrackingReminderSettings> {
    const organisation = await this.organisations.findOneOrFail({
      where: { id: organisationId },
    });
    const settings = organisation.settings as OrganisationSettings;

    return {
      intervalMinutes:
        settings.reminderIntervalMinutes ?? DEFAULT_REMINDER_INTERVAL_MINUTES,
      delivery: settings.reminderDelivery ?? DEFAULT_REMINDER_DELIVERY,
      workingHoursPerDay:
        settings.workingHoursPerDay ?? DEFAULT_WORKING_HOURS_PER_DAY,
    };
  }

  /** The limits in force for one member: their own override where set,
   * the Organisation's otherwise. */
  async getWorkTimeLimits(
    organisationId: string,
    userId: string,
  ): Promise<WorkTimeLimits> {
    const organisation = await this.organisations.findOneOrFail({
      where: { id: organisationId },
    });
    const settings = organisation.settings as OrganisationSettings;
    const membership = await this.memberships.findOne({
      where: { userId, organisationId, status: MembershipStatus.ACTIVE },
    });

    const toHours = (value: string | null | undefined): number | null =>
      value === null || value === undefined ? null : Number(value);

    return {
      expectedWorkDays:
        membership?.expectedWorkDays ??
        settings.expectedWorkDays ??
        DEFAULT_WORK_TIME_LIMITS.expectedWorkDays,
      trackingDisabledDays:
        membership?.trackingDisabledDays ??
        settings.trackingDisabledDays ??
        DEFAULT_WORK_TIME_LIMITS.trackingDisabledDays,
      expectedWeeklyHours:
        toHours(membership?.expectedWeeklyHours) ??
        settings.expectedWeeklyHours ??
        null,
      weeklyLimitHours:
        toHours(membership?.weeklyLimitHours) ??
        settings.weeklyLimitHours ??
        null,
      dailyLimitHours:
        toHours(membership?.dailyLimitHours) ??
        settings.dailyLimitHours ??
        null,
    };
  }

  /**
   * Whether this user may see their *own* tracked activity (Activity page +
   * dashboard activity widgets). Admins and team managers always may — they
   * can already see everyone they oversee; everyone else gets their
   * per-member override, else the organisation default. The self-view
   * activity endpoints (screenshots, URLs, apps) call this and return empty
   * results when it is false, so a member cannot tell — from the API any
   * more than from the UI — that the data is being collected.
   *
   * Resolves from the database, never a JWT claim, like every other role
   * check here (see docs/adr/0005).
   */
  async mayViewOwnActivity(
    organisationId: string,
    userId: string,
  ): Promise<boolean> {
    const membership = await this.memberships.findOne({
      where: {
        userId,
        organisationId,
        status: MembershipStatus.ACTIVE,
      },
      relations: { teamMemberships: true },
    });
    if (!membership) return false;
    if (membership.role === MembershipRole.ADMIN || actsAsManager(membership)) {
      return true;
    }
    const organisation = await this.organisations.findOneOrFail({
      where: { id: organisationId },
    });
    const settings = organisation.settings as OrganisationSettings;
    return resolveCanViewOwnActivity(
      settings.membersCanViewOwnActivity,
      membership.canViewOwnActivity,
    );
  }

  /** Narrow, like `getIdlePolicy`: the screenshots service needs only
   * this one flag to decide whether a member may delete their own. */
  async membersCanDeleteScreenshots(organisationId: string): Promise<boolean> {
    const organisation = await this.organisations.findOneOrFail({
      where: { id: organisationId },
    });
    const settings = organisation.settings as OrganisationSettings;
    return settings.membersCanDeleteScreenshots ?? false;
  }

  /** Narrow, like `getIdlePolicy`: the dashboard services bucket time by
   * week, on the organisation's own calendar, and need this without the
   * whole `OrganisationProfile`. */
  async getWeekCalendar(
    organisationId: string,
  ): Promise<{ weekStartsOn: WeekStart; timezone: string }> {
    const organisation = await this.organisations.findOneOrFail({
      where: { id: organisationId },
    });
    const settings = organisation.settings as OrganisationSettings;

    return {
      weekStartsOn: settings.weekStartsOn ?? DEFAULT_WEEK_START,
      timezone: settings.timezone ?? DEFAULT_TIMEZONE,
    };
  }

  /** Narrow, like `getWeekCalendar`: time-entry and project routes gate on it
   * without needing the whole `OrganisationProfile`. Per person: their own
   * override, else the organisation default. */
  async getProjectsEnabled(
    organisationId: string,
    userId: string,
  ): Promise<boolean> {
    const organisation = await this.organisations.findOneOrFail({
      where: { id: organisationId },
    });
    const settings = organisation.settings as OrganisationSettings;
    const membership = await this.memberships.findOne({
      where: { userId, organisationId, status: MembershipStatus.ACTIVE },
    });

    return resolveProjectsEnabled(
      settings.projectsEnabled,
      membership?.projectsEnabled,
    );
  }

  /**
   * Whether this person is an admin of the organisation right now — read
   * from their active Membership, never from a token (ADR-0005). Devices
   * use it to offer admin-only links, such as deleting the account.
   */
  async isAdmin(organisationId: string, userId: string): Promise<boolean> {
    return this.memberships.exists({
      where: {
        userId,
        organisationId,
        status: MembershipStatus.ACTIVE,
        role: MembershipRole.ADMIN,
      },
    });
  }

  /**
   * The organisation-wide defaults Insights Performance reads once and then
   * resolves per member against each Membership's own overrides — so
   * averaging over a whole organisation costs one settings read, not one
   * per member. Narrow for the same reason as `getWorkingHoursPolicy`.
   */
  async getInsightsDefaults(organisationId: string): Promise<{
    timezone: string;
    hoursPerDay: number;
    expectedWorkDays: number[];
    activityTrackingEnabled: boolean | undefined;
    appUrlTracking: AppUrlTracking;
  }> {
    const organisation = await this.organisations.findOneOrFail({
      where: { id: organisationId },
    });
    const settings = organisation.settings as OrganisationSettings;

    return {
      timezone: settings.timezone ?? DEFAULT_TIMEZONE,
      hoursPerDay:
        settings.workingHoursPerDay ?? DEFAULT_WORKING_HOURS_POLICY.hoursPerDay,
      expectedWorkDays:
        settings.expectedWorkDays ?? DEFAULT_WORK_TIME_LIMITS.expectedWorkDays,
      activityTrackingEnabled: settings.activityTrackingEnabled,
      appUrlTracking: settings.appUrlTracking ?? DEFAULT_APP_URL_TRACKING,
    };
  }

  /**
   * Read by other services (e.g. the dashboard summary) that need the
   * daily-hours target without depending on the full `OrganisationProfile`
   * shape — same rationale as `getIdlePolicy`. Informational only: nothing
   * enforces this as a cap anywhere.
   */
  async getWorkingHoursPolicy(
    organisationId: string,
  ): Promise<WorkingHoursPolicy> {
    const organisation = await this.organisations.findOneOrFail({
      where: { id: organisationId },
    });
    const settings = organisation.settings as OrganisationSettings;

    return {
      hoursPerDay:
        settings.workingHoursPerDay ?? DEFAULT_WORKING_HOURS_POLICY.hoursPerDay,
    };
  }

  /**
   * Read by the desktop agent (via DeviceTrackingController) to decide
   * whether to run its local window-tracking sampling loop — kept as its
   * own narrow method rather than making device routes depend on the full
   * `OrganisationProfile` shape (same rationale as `getIdlePolicy`).
   */
  /** Without `userId` only the organisation default is returned — all a
   * caller asking about the org as a whole (disclosure) needs. */
  async getCaptureSettings(
    organisationId: string,
    userId?: string,
  ): Promise<CaptureSettings> {
    const organisation = await this.organisations.findOneOrFail({
      where: { id: organisationId },
    });
    const settings = organisation.settings as OrganisationSettings;
    const membership = userId
      ? await this.memberships.findOne({
          where: {
            userId,
            organisationId,
            status: MembershipStatus.ACTIVE,
          },
        })
      : null;

    // One number carries both questions for screenshots: `0` is "None",
    // which is how a member is switched off while the organisation is on.
    // The organisation has no "None" of its own — `screenshotsEnabled` is
    // its off switch — so it collapses to 0 here.
    const organisationFrequency =
      (settings.screenshotsEnabled ?? false)
        ? (settings.screenshotFrequencySeconds ??
          DEFAULT_CAPTURE_SETTINGS.screenshotFrequencySeconds)
        : 0;
    const frequencySeconds =
      membership?.screenshotFrequencySeconds ?? organisationFrequency;

    return {
      windowTrackingEnabled:
        settings.windowTrackingEnabled ??
        DEFAULT_CAPTURE_SETTINGS.windowTrackingEnabled,
      activityTrackingEnabled: resolveActivityTrackingEnabled(
        settings.activityTrackingEnabled,
        membership?.activityTrackingEnabled,
      ),
      appUrlTracking:
        membership?.appUrlTracking ??
        settings.appUrlTracking ??
        DEFAULT_CAPTURE_SETTINGS.appUrlTracking,
      allowedApps:
        membership?.allowedApps ??
        settings.allowedApps ??
        DEFAULT_CAPTURE_SETTINGS.allowedApps,
      screenshotsEnabled: frequencySeconds > 0,
      // Kept sane even while disabled: the agent feeds this straight to
      // `setIntervalMs`, which has no meaning for 0.
      screenshotFrequencySeconds:
        frequencySeconds > 0
          ? frequencySeconds
          : DEFAULT_CAPTURE_SETTINGS.screenshotFrequencySeconds,
      screenshotRetentionDays:
        settings.screenshotRetentionDays ??
        DEFAULT_CAPTURE_SETTINGS.screenshotRetentionDays,
      locationTracking:
        settings.locationTracking ?? DEFAULT_CAPTURE_SETTINGS.locationTracking,
    };
  }

  private toProfile(
    organisation: Organisation,
    role: MembershipRole,
    userId: string,
    canViewOthers: boolean,
    /** The caller's own override; `null`/omitted inherits the org default. */
    membershipModifyTime: TimesheetModifyTime | null = null,
    membershipCanDeleteScreenshots: boolean | null = null,
    membershipCanViewOwnActivity: boolean | null = null,
    projects: { override: boolean | null; anySwitchedOn: boolean } = {
      override: null,
      anySwitchedOn: false,
    },
  ): OrganisationProfile {
    const settings = organisation.settings as OrganisationSettings;
    const modifyTime =
      settings.timesheetModifyTime ?? DEFAULT_TIMESHEET_MODIFY_TIME;

    return {
      id: organisation.publicId,
      name: organisation.name,
      address: settings.address ?? null,
      industry: settings.industry ?? null,
      taxId: settings.taxId ?? null,
      website: settings.website ?? null,
      billingEmail: organisation.billingEmail ?? null,
      ownerEmail: organisation.owner?.email ?? null,
      role,
      canViewOthers,
      idleHandling: settings.idleHandling ?? DEFAULT_IDLE_POLICY.handling,
      idleThresholdMinutes:
        settings.idleThresholdMinutes ?? DEFAULT_IDLE_POLICY.thresholdMinutes,
      windowTrackingEnabled:
        settings.windowTrackingEnabled ??
        DEFAULT_CAPTURE_SETTINGS.windowTrackingEnabled,
      // The org default alone — the settings page edits that, not the
      // caller's own override.
      activityTrackingEnabled: resolveActivityTrackingEnabled(
        settings.activityTrackingEnabled,
        null,
      ),
      appUrlTracking: settings.appUrlTracking ?? DEFAULT_APP_URL_TRACKING,
      allowedApps: settings.allowedApps ?? DEFAULT_ALLOWED_APPS,
      membersCanDeleteScreenshots:
        settings.membersCanDeleteScreenshots ?? false,
      // Finance is off the screenshots endpoints entirely (see
      // ScreenshotsController's @RequireRole), so never promise it one.
      canDeleteOwnScreenshots:
        role !== MembershipRole.FINANCE &&
        (role === MembershipRole.ADMIN ||
          (membershipCanDeleteScreenshots ??
            settings.membersCanDeleteScreenshots ??
            false)),
      // The org default alone, and deliberately unresolved: `null` is
      // "never set", which the toggle shows differently from a choice.
      membersCanViewOwnActivity: settings.membersCanViewOwnActivity ?? null,
      // Admins and team managers always see their own activity (they can
      // already see everyone they oversee); everyone else, their override
      // else the org default.
      canViewOwnActivity:
        canViewOthers ||
        resolveCanViewOwnActivity(
          settings.membersCanViewOwnActivity,
          membershipCanViewOwnActivity,
        ),
      workTimeLimits: {
        expectedWorkDays:
          settings.expectedWorkDays ??
          DEFAULT_WORK_TIME_LIMITS.expectedWorkDays,
        trackingDisabledDays:
          settings.trackingDisabledDays ??
          DEFAULT_WORK_TIME_LIMITS.trackingDisabledDays,
        expectedWeeklyHours: settings.expectedWeeklyHours ?? null,
        weeklyLimitHours: settings.weeklyLimitHours ?? null,
        dailyLimitHours: settings.dailyLimitHours ?? null,
      },
      trackingReminders: {
        intervalMinutes:
          settings.reminderIntervalMinutes ?? DEFAULT_REMINDER_INTERVAL_MINUTES,
        delivery: settings.reminderDelivery ?? DEFAULT_REMINDER_DELIVERY,
      },
      timesheetModifyTime: modifyTime,
      // An admin always may; Modify time governs everyone else.
      canModifyTime:
        role === MembershipRole.ADMIN ||
        (membershipModifyTime ?? modifyTime) === 'add_edit',
      timesheetRequireApproval:
        settings.timesheetRequireApproval ?? DEFAULT_TIMESHEET_REQUIRE_APPROVAL,
      timesheetManagersApproveOwn:
        settings.timesheetManagersApproveOwn ??
        DEFAULT_TIMESHEET_MANAGERS_APPROVE_OWN,
      timesheetRequireReason:
        settings.timesheetRequireReason ?? DEFAULT_TIMESHEET_REQUIRE_REASON,
      locationTracking:
        settings.locationTracking ?? DEFAULT_CAPTURE_SETTINGS.locationTracking,
      screenshotsEnabled:
        settings.screenshotsEnabled ??
        DEFAULT_CAPTURE_SETTINGS.screenshotsEnabled,
      screenshotFrequencySeconds:
        settings.screenshotFrequencySeconds ??
        DEFAULT_CAPTURE_SETTINGS.screenshotFrequencySeconds,
      screenshotRetentionDays:
        settings.screenshotRetentionDays ??
        DEFAULT_CAPTURE_SETTINGS.screenshotRetentionDays,
      workingHoursPerDay:
        settings.workingHoursPerDay ?? DEFAULT_WORKING_HOURS_POLICY.hoursPerDay,
      timezone: settings.timezone ?? DEFAULT_TIMEZONE,
      weekStartsOn: settings.weekStartsOn ?? DEFAULT_WEEK_START,
      personalSummaryEmails: resolveSummaryFrequency(
        settings.personalSummaryEmails,
        null,
      ),
      teamSummaryEmails: resolveSummaryFrequency(
        settings.teamSummaryEmails,
        null,
      ),
      projectsEnabled: resolveProjectsEnabled(
        settings.projectsEnabled,
        projects.override,
      ),
      projectsDefaultEnabled:
        settings.projectsEnabled ?? DEFAULT_PROJECTS_ENABLED,
      projectsManageable:
        resolveProjectsEnabled(settings.projectsEnabled, projects.override) ||
        ((role === MembershipRole.ADMIN || role === MembershipRole.MANAGER) &&
          ((settings.projectsEnabled ?? DEFAULT_PROJECTS_ENABLED) ||
            projects.anySwitchedOn)),
      userId,
      isOwner: organisation.ownerUserId === userId,
      deletionScheduledFor:
        organisation.deletionScheduledFor?.toISOString() ?? null,
      suspendedAt: organisation.suspendedAt?.toISOString() ?? null,
      purgeAt: organisation.purgeAt?.toISOString() ?? null,
    };
  }
}
