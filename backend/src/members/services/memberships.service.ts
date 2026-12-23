import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Not, Repository } from 'typeorm';
import {
  ENTITLEMENTS,
  type Entitlements,
} from '../../entitlements/entitlements';
import { AuditLogService } from '../../audit-log/services/audit-log.service';
import { AuthService } from '../../auth/services/auth.service';
import { TwoFactorService } from '../../auth/services/two-factor.service';
import { DevicesService } from '../../devices/services/devices.service';
import { getManagerScopeTeamIds } from '../../common/manager-scope.util';
import { Membership } from '../../database/entities/membership.entity';
import { Organisation } from '../../database/entities/organisation.entity';
import { MembershipRole } from '../../database/entities/membership-role.enum';
import { MembershipStatus } from '../../database/entities/membership-status.enum';
import { User } from '../../database/entities/user.entity';
import type { AllowedApps } from '../../organisations/allowed-apps';
import type { AppUrlTracking } from '../../organisations/app-url-tracking';
import { resolveActivityTrackingEnabled } from '../../organisations/capture-settings';
import type {
  SummaryAudience,
  SummaryFrequency,
} from '../../organisations/summary-emails';
import type { TimesheetModifyTime } from '../../organisations/timesheet-settings';
import { TimeEntriesService } from '../../time-entries/services/time-entries.service';
import { UpdateMembershipDto } from '../dto/update-membership.dto';

/**
 * The only fields a manager may change on someone else's Membership.
 * Everything else is a per-member override of an organisation setting, which
 * the admin-only Settings screens own. An allow-list rather than a blocked
 * list: the blocked list went stale every time an override was added.
 */
const MANAGER_EDITABLE_FIELDS: ReadonlySet<keyof UpdateMembershipDto> = new Set(
  [
    'role',
    'deactivate',
    'disclosureRegion',
    'firstName',
    'lastName',
    // A team manager may hide/show a member's own activity view — the one
    // org-setting override intentionally delegated to managers, still
    // scoped to members of a team they manage (see assertManagerCanModify's
    // team check). Every other override stays admin-only.
    'canViewOwnActivity',
  ],
);

/** The overrides a request names — for the manager check and the audit row. */
function overridesIn(
  dto: UpdateMembershipDto,
): Partial<Record<keyof UpdateMembershipDto, unknown>> {
  return Object.fromEntries(
    (Object.entries(dto) as [keyof UpdateMembershipDto, unknown][]).filter(
      ([field, value]) =>
        value !== undefined && !MANAGER_EDITABLE_FIELDS.has(field),
    ),
  );
}

export interface ActiveMemberSummary {
  id: string;
  userId: string;
  email: string;
  name: string | null;
  role: MembershipRole;
  teamIds: string[];
  status: MembershipStatus;
  joinedAt: Date;
  /** Whether they log in with a code as well as their password. */
  twoFactorEnabled: boolean;
  disclosureRegion: string | null;
  /** Their own IANA zone; null until a client has reported one. */
  timezone: string | null;
  /** `null` means inherit the Organisation's default. */
  appUrlTracking: AppUrlTracking | null;
  /** `null` means inherit the Organisation's Record activity default. */
  activityTrackingEnabled: boolean | null;
  /** `null` inherits the Organisation's "Members can see their own
   * activity" default; `true`/`false` override it either way. */
  canViewOwnActivity: boolean | null;
  /** `null` inherits the Organisation's Projects default; `true`/`false`
   * override it either way. */
  projectsEnabled: boolean | null;
  /** `null` means inherit the Organisation's "Allowed apps" default. */
  allowedApps: AllowedApps | null;
  /** Work time limit overrides; each `null` inherits the Organisation's. */
  expectedWorkDays: number[] | null;
  trackingDisabledDays: number[] | null;
  expectedWeeklyHours: number | null;
  expectedDailyHours: number | null;
  weeklyLimitHours: number | null;
  dailyLimitHours: number | null;
  /** `null` inherits the Organisation's; `0` is "None". */
  screenshotFrequencySeconds: number | null;
  /** `null` inherits the Organisation's screenshot-deletion setting. */
  canDeleteScreenshots: boolean | null;
  /** `null` means inherit the Organisation's Timesheets "Modify time" default. */
  timesheetModifyTime: TimesheetModifyTime | null;
  /** `null` means inherit the Organisation's Timesheets "Require approval" default. */
  timesheetRequireApproval: boolean | null;
  /** Whether they manage at least one team — who team summary emails
   * can go to, besides admins. */
  managesTeam: boolean;
  /** `null` inherits the Organisation's summary email defaults. */
  personalSummaryEmails: SummaryFrequency | null;
  teamSummaryEmails: SummaryFrequency | null;
}

/** A Members-page row — list-only, since `update()` doesn't load the
 * project memberships this count comes from. */
export interface ActiveMemberListItem extends ActiveMemberSummary {
  /** Direct ProjectMemberships only (not access via a Team), matching the
   * Projects page's Members column. */
  projectIds: string[];
}

export interface TwoFactorResetResult {
  membershipId: string;
  email: string | null;
  outcome: 'reset' | 'skipped';
  message?: string;
}

export interface PasswordResetResult {
  membershipId: string;
  email: string | null;
  outcome: 'sent' | 'skipped';
  message?: string;
}

/** `numeric` crosses the driver as a string; null stays null, meaning
 * "inherit" rather than zero. */
function toNumericColumn(value: number | null): string | null {
  return value === null ? null : String(value);
}

function fromNumericColumn(value: string | null): number | null {
  return value === null || value === undefined ? null : Number(value);
}

@Injectable()
export class MembershipsService {
  constructor(
    @InjectRepository(Membership)
    private readonly memberships: Repository<Membership>,
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly auditLogService: AuditLogService,
    private readonly devicesService: DevicesService,
    private readonly authService: AuthService,
    private readonly timeEntriesService: TimeEntriesService,
    private readonly twoFactorService: TwoFactorService,
    @Inject(ENTITLEMENTS)
    private readonly entitlements: Entitlements,
  ) {}

  /**
   * Admins see every active member; managers are scoped to the team(s) they
   * manage (see docs/adr/0008 for the history of this scoping, now backed
   * by the real `team_memberships` join table).
   */
  async listActiveForOrganisation(
    organisationId: string,
    callerUserId: string,
  ): Promise<ActiveMemberListItem[]> {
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

    let memberships: Membership[];

    if (caller.role !== MembershipRole.ADMIN) {
      const scopeTeamIds = getManagerScopeTeamIds(caller);
      if (scopeTeamIds.length === 0) {
        // A teamless (or non-managing) manager manages no team, so they see
        // no members — not "no team filter", which would otherwise leak
        // every other teamless membership to them.
        return [];
      }

      memberships = await this.memberships
        .createQueryBuilder('membership')
        .innerJoinAndSelect('membership.user', 'user')
        .innerJoin(
          'membership.teamMemberships',
          'scopeTm',
          'scopeTm.teamId IN (:...scopeTeamIds)',
          { scopeTeamIds },
        )
        .leftJoinAndSelect('membership.teamMemberships', 'allTm')
        .leftJoinAndSelect('membership.projectMemberships', 'projectMembership')
        .where('membership.organisationId = :organisationId', {
          organisationId,
        })
        .andWhere('membership.status = :status', {
          status: MembershipStatus.ACTIVE,
        })
        // canViewMembership in SQL, themselves excepted: this list is also
        // how a manager reaches their own row.
        .andWhere(
          `(membership.id = :callerId OR (membership.role != :adminRole AND EXISTS (
             SELECT 1 FROM team_memberships plain
             WHERE plain."membershipId" = membership.id AND NOT plain."isManager"
               AND plain."teamId" IN (:...scopeTeamIds)
           )))`,
          {
            adminRole: MembershipRole.ADMIN,
            callerId: caller.id,
            scopeTeamIds,
          },
        )
        .orderBy('membership.createdAt', 'ASC')
        .getMany();
    } else {
      memberships = await this.memberships.find({
        where: { organisationId, status: MembershipStatus.ACTIVE },
        relations: {
          user: true,
          teamMemberships: true,
          projectMemberships: true,
        },
        order: { createdAt: 'ASC' },
      });
    }

    return memberships.map((membership) => ({
      ...this.toSummary(membership),
      projectIds: (membership.projectMemberships ?? []).map(
        (projectMembership) => projectMembership.projectId,
      ),
    }));
  }

  /**
   * RoleGuard/@RequireRole upstream only confirms the caller is an
   * admin/manager of this Organisation. Regardless of role, nobody can
   * change their own role or deactivate their own Membership — that's a
   * blanket rule, not a manager-specific one (self-deactivation is a
   * one-way footgun; a deactivated Membership can't reactivate itself).
   * Beyond that, an admin can freely change any *other* Membership's role
   * (including granting/demoting admin) or deactivate it. A manager
   * caller is further restricted: they can never touch an admin's
   * Membership (current or requested role), and stay scoped to the
   * team(s) they manage, same as listActiveForOrganisation.
   */
  async update(
    organisationId: string,
    membershipId: string,
    actorUserId: string,
    dto: UpdateMembershipDto,
  ): Promise<ActiveMemberSummary> {
    const caller = await this.memberships.findOne({
      where: {
        userId: actorUserId,
        organisationId,
        status: MembershipStatus.ACTIVE,
      },
      relations: { teamMemberships: true },
    });

    if (!caller) {
      throw new NotFoundException('Membership not found.');
    }

    const membership = await this.memberships.findOne({
      where: { id: membershipId, organisationId },
      relations: { user: true, teamMemberships: true },
    });

    if (!membership) {
      throw new NotFoundException('Membership not found.');
    }

    if (caller.id === membership.id) {
      if (dto.role !== undefined || dto.deactivate) {
        throw new ForbiddenException(
          'You cannot change your own role or deactivate your own membership.',
        );
      }
      // Beyond the universal role/deactivate self-block above, a manager
      // can never modify their own Membership at all (see CONTEXT.md's
      // MembershipRole entry) — this covers every other editable field
      // (currently just disclosureRegion), not just role/deactivate. An
      // admin editing their own disclosureRegion is fine: there's no
      // self-demotion-style footgun in it, unlike role/deactivate.
      if (caller.role !== MembershipRole.ADMIN) {
        throw new ForbiddenException(
          'Managers cannot modify their own membership.',
        );
      }
    }

    if (caller.role !== MembershipRole.ADMIN) {
      this.assertManagerCanModify(caller, membership, dto);
    }

    const losesAdmin =
      membership.role === MembershipRole.ADMIN &&
      ((dto.role !== undefined && dto.role !== MembershipRole.ADMIN) ||
        dto.deactivate === true);

    if (losesAdmin) {
      await this.assertNotLastAdmin(organisationId, membershipId);
    }

    if (dto.role !== undefined) {
      membership.role = dto.role;
    }

    if (dto.disclosureRegion !== undefined) {
      membership.disclosureRegion = dto.disclosureRegion;
    }

    if (dto.appUrlTracking !== undefined) {
      membership.appUrlTracking = dto.appUrlTracking;
    }
    if (dto.activityTrackingEnabled !== undefined) {
      const organisationDefault =
        await this.organisationRecordsActivity(organisationId);
      const wasRecording = resolveActivityTrackingEnabled(
        organisationDefault,
        membership.activityTrackingEnabled,
      );
      membership.activityTrackingEnabled = dto.activityTrackingEnabled;
      if (
        wasRecording &&
        !resolveActivityTrackingEnabled(
          organisationDefault,
          membership.activityTrackingEnabled,
        )
      ) {
        membership.activityTrackingOffSince = new Date();
      }
    }
    if (dto.canViewOwnActivity !== undefined) {
      membership.canViewOwnActivity = dto.canViewOwnActivity;
    }
    if (dto.projectsEnabled !== undefined) {
      membership.projectsEnabled = dto.projectsEnabled;
    }
    if (dto.allowedApps !== undefined) {
      membership.allowedApps = dto.allowedApps;
    }
    if (dto.expectedWorkDays !== undefined) {
      membership.expectedWorkDays = dto.expectedWorkDays;
    }
    if (dto.trackingDisabledDays !== undefined) {
      membership.trackingDisabledDays = dto.trackingDisabledDays;
    }
    if (dto.expectedWeeklyHours !== undefined) {
      membership.expectedWeeklyHours = toNumericColumn(dto.expectedWeeklyHours);
    }
    if (dto.expectedDailyHours !== undefined) {
      membership.expectedDailyHours = toNumericColumn(dto.expectedDailyHours);
    }
    if (dto.weeklyLimitHours !== undefined) {
      membership.weeklyLimitHours = toNumericColumn(dto.weeklyLimitHours);
    }
    if (dto.dailyLimitHours !== undefined) {
      membership.dailyLimitHours = toNumericColumn(dto.dailyLimitHours);
    }
    if (dto.canDeleteScreenshots !== undefined) {
      membership.canDeleteScreenshots = dto.canDeleteScreenshots;
    }
    if (dto.screenshotFrequencySeconds !== undefined) {
      membership.screenshotFrequencySeconds = dto.screenshotFrequencySeconds;
    }

    if (dto.timesheetModifyTime !== undefined) {
      membership.timesheetModifyTime = dto.timesheetModifyTime;
    }

    if (dto.timesheetRequireApproval !== undefined) {
      membership.timesheetRequireApproval = dto.timesheetRequireApproval;
    }

    if (dto.personalSummaryEmails !== undefined) {
      membership.personalSummaryEmails = dto.personalSummaryEmails;
    }
    if (dto.teamSummaryEmails !== undefined) {
      membership.teamSummaryEmails = dto.teamSummaryEmails;
    }

    const overrides = overridesIn(dto);
    const renames = dto.firstName !== undefined || dto.lastName !== undefined;
    if (renames) {
      const user = membership.user;
      user.firstName = dto.firstName ?? user.firstName;
      user.lastName = dto.lastName ?? user.lastName;
      user.name = [user.firstName, user.lastName].filter(Boolean).join(' ');
    }

    if (dto.deactivate) {
      membership.status = MembershipStatus.DEACTIVATED;
      membership.deactivatedAt = new Date();
    }

    await this.dataSource.transaction(async (manager) => {
      await manager.save(Membership, membership);
      // Saving the Membership doesn't cascade to its User.
      if (renames) {
        await manager.save(User, membership.user);
      }

      await this.auditLogService.record(manager, {
        action: 'membership.updated',
        organisationId,
        actorUserId,
        metadata: {
          membershipId,
          role: dto.role,
          disclosureRegion: dto.disclosureRegion,
          renamed: renames,
          deactivated: dto.deactivate ?? false,
          // Omitted when empty, so an ordinary rename keeps its old shape.
          ...(Object.keys(overrides).length > 0 ? { overrides } : {}),
        },
      });

      if (dto.deactivate) {
        await this.devicesService.signOutAllForUser(
          manager,
          organisationId,
          membership.userId,
          actorUserId,
        );
      }
    });

    if (dto.allowedApps !== undefined) {
      await this.timeEntriesService.stopEntriesDisallowedByApps(
        organisationId,
        membershipId,
      );
    }

    // Deactivating takes someone off the bill. After the transaction, so a
    // failed sync can never roll back the deactivation itself.
    if (dto.deactivate) {
      await this.entitlements.syncSeats(organisationId);
    }

    // Re-read rather than echo the object we just built: the hour columns
    // are `numeric(5,2)`, so Postgres rounds what it stores, and returning
    // the in-memory value would report something the database doesn't hold.
    const saved = await this.memberships.findOne({
      where: { id: membershipId },
      relations: { user: true, teamMemberships: true },
    });
    return this.toSummary(saved ?? membership);
  }

  /**
   * Emails each listed member the standard password-reset link (the same
   * one "Forgot password" sends) — the caller never sees or sets anyone's
   * password. Uses the same who-can-modify-whom rules as `update`: never
   * yourself (use Forgot password instead), and a manager only for
   * non-admin members of a team they manage. Anyone not eligible, or who
   * hasn't set a password yet, is reported as skipped rather than failing
   * the whole batch.
   */
  async sendPasswordResets(
    organisationId: string,
    actorUserId: string,
    membershipIds: string[],
  ): Promise<PasswordResetResult[]> {
    const caller = await this.memberships.findOne({
      where: {
        userId: actorUserId,
        organisationId,
        status: MembershipStatus.ACTIVE,
      },
      relations: { teamMemberships: true },
    });

    if (!caller) {
      throw new NotFoundException('Membership not found.');
    }

    const targets = await this.memberships.find({
      where: {
        id: In([...new Set(membershipIds)]),
        organisationId,
        status: MembershipStatus.ACTIVE,
      },
      relations: { user: true, teamMemberships: true },
    });
    const targetsById = new Map(targets.map((target) => [target.id, target]));

    const results: PasswordResetResult[] = [];
    for (const membershipId of new Set(membershipIds)) {
      const target = targetsById.get(membershipId);
      if (!target) {
        results.push({
          membershipId,
          email: null,
          outcome: 'skipped',
          message: 'Member not found.',
        });
        continue;
      }

      const email = target.user.email;
      const skip = (message: string) =>
        results.push({ membershipId, email, outcome: 'skipped', message });

      if (target.id === caller.id) {
        skip('Use "Forgot password" to reset your own password.');
        continue;
      }
      if (
        caller.role !== MembershipRole.ADMIN &&
        !this.managerCanModify(caller, target, undefined)
      ) {
        skip('You can only reset passwords for members of your own team.');
        continue;
      }
      if (!target.user.passwordHash) {
        skip("This person hasn't set a password yet.");
        continue;
      }

      await this.authService.forgotPassword({ email });
      await this.dataSource.transaction((manager) =>
        this.auditLogService.record(manager, {
          action: 'membership.password_reset_sent',
          organisationId,
          actorUserId,
          metadata: { membershipId },
        }),
      );
      results.push({ membershipId, email, outcome: 'sent' });
    }

    return results;
  }

  /**
   * Turns two-step login off for a member who has lost both their phone
   * and their recovery codes, so they can log in with their password and
   * set it up again. Admin-only (the route says so), never for yourself —
   * you'd use a recovery code — and recorded in the audit log, since it
   * takes a protection off someone else's account.
   */
  async resetTwoFactor(
    organisationId: string,
    actorUserId: string,
    membershipId: string,
  ): Promise<ActiveMemberSummary> {
    const target = await this.memberships.findOne({
      where: {
        id: membershipId,
        organisationId,
        status: MembershipStatus.ACTIVE,
      },
      relations: { user: true, teamMemberships: true },
    });

    if (!target) {
      throw new NotFoundException('Member not found.');
    }
    if (target.userId === actorUserId) {
      throw new ForbiddenException(
        "You can't reset your own two-step login. Use a recovery code to log in, then turn it off from your account.",
      );
    }
    if (!this.twoFactorService.isEnabled(target.user)) {
      throw new ConflictException('Two-step login is already off for them.');
    }

    await this.clearTwoFactor(organisationId, actorUserId, target);

    target.user.twoFactorEnabledAt = null;
    return this.toSummary(target);
  }

  /**
   * `resetTwoFactor` for many members at once, e.g. everyone, after the
   * organisation's authenticator setup went wrong for all of them. The same
   * rules hold per member, but someone they don't apply to is skipped
   * rather than failing the batch: yourself, a member with it already off,
   * and anyone not in this organisation. Each reset is its own audit row.
   */
  async resetTwoFactorMany(
    organisationId: string,
    actorUserId: string,
    membershipIds: string[],
  ): Promise<TwoFactorResetResult[]> {
    const ids = [...new Set(membershipIds)];
    const targets = await this.memberships.find({
      where: {
        id: In(ids),
        organisationId,
        status: MembershipStatus.ACTIVE,
      },
      relations: { user: true },
    });
    const targetsById = new Map(targets.map((target) => [target.id, target]));

    const results: TwoFactorResetResult[] = [];
    for (const membershipId of ids) {
      const target = targetsById.get(membershipId);
      if (!target) {
        results.push({
          membershipId,
          email: null,
          outcome: 'skipped',
          message: 'Member not found.',
        });
        continue;
      }

      const email = target.user.email;
      const skip = (message: string) =>
        results.push({ membershipId, email, outcome: 'skipped', message });

      if (target.userId === actorUserId) {
        skip('Use a recovery code to log in, then turn it off yourself.');
        continue;
      }
      if (!this.twoFactorService.isEnabled(target.user)) {
        skip('Two-step login is already off for them.');
        continue;
      }

      await this.clearTwoFactor(organisationId, actorUserId, target);
      results.push({ membershipId, email, outcome: 'reset' });
    }

    return results;
  }

  private async clearTwoFactor(
    organisationId: string,
    actorUserId: string,
    target: Membership,
  ): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      await this.twoFactorService.clear(manager, target.userId);
      await this.auditLogService.record(manager, {
        action: 'membership.two_factor_reset',
        organisationId,
        actorUserId,
        metadata: { membershipId: target.id, userId: target.userId },
      });
    });
  }

  /** The non-throwing form of `assertManagerCanModify`. */

  private managerCanModify(
    caller: Membership,
    target: Membership,
    requestedRole: MembershipRole | undefined,
  ): boolean {
    try {
      this.assertManagerCanModify(caller, target, { role: requestedRole });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Self-modification is already blocked universally above. Beyond that,
   * admin access is off-limits to managers entirely: they can't touch a
   * Membership that's currently admin, and can't grant admin to anyone.
   * They're otherwise scoped to the team(s) they manage, same as the
   * member list.
   */
  private assertManagerCanModify(
    caller: Membership,
    target: Membership,
    dto: UpdateMembershipDto,
  ): void {
    if (
      target.role === MembershipRole.ADMIN ||
      dto.role === MembershipRole.ADMIN
    ) {
      throw new ForbiddenException(
        "Managers cannot modify an admin's role or access.",
      );
    }

    if (Object.keys(overridesIn(dto)).length > 0) {
      throw new ForbiddenException(
        "Only an admin can change a member's organisation settings. A manager can change their role, status, name, disclosure region and activity visibility.",
      );
    }

    const scopeTeamIds = getManagerScopeTeamIds(caller);
    const targetTeamIds = (target.teamMemberships ?? []).map(
      (teamMembership) => teamMembership.teamId,
    );
    const sharesManagedTeam = targetTeamIds.some((teamId) =>
      scopeTeamIds.includes(teamId),
    );

    if (scopeTeamIds.length === 0 || !sharesManagedTeam) {
      throw new ForbiddenException(
        'You can only manage members on your own team.',
      );
    }
  }

  private async assertNotLastAdmin(
    organisationId: string,
    excludingMembershipId: string,
  ): Promise<void> {
    const remainingAdmins = await this.memberships.count({
      where: {
        organisationId,
        role: MembershipRole.ADMIN,
        status: MembershipStatus.ACTIVE,
        id: Not(excludingMembershipId),
      },
    });

    if (remainingAdmins === 0) {
      throw new ConflictException(
        'This organisation must always have at least one active admin.',
      );
    }
  }

  private toSummary(membership: Membership): ActiveMemberSummary {
    return {
      id: membership.id,
      userId: membership.userId,
      email: membership.user.email,
      name: membership.user.name,
      timezone: membership.user.timezone,
      role: membership.role,
      teamIds: (membership.teamMemberships ?? []).map(
        (teamMembership) => teamMembership.teamId,
      ),
      status: membership.status,
      joinedAt: membership.createdAt,
      // `!= null`: a partially-selected row leaves this undefined.
      twoFactorEnabled: membership.user.twoFactorEnabledAt != null,
      disclosureRegion: membership.disclosureRegion,
      appUrlTracking: membership.appUrlTracking,
      // `?? null`: a partially-selected row leaves this undefined.
      activityTrackingEnabled: membership.activityTrackingEnabled ?? null,
      canViewOwnActivity: membership.canViewOwnActivity ?? null,
      projectsEnabled: membership.projectsEnabled ?? null,
      allowedApps: membership.allowedApps,
      // `?? null`, because a partially-selected row leaves these
      // undefined, and the summary promises null for "inherits".
      expectedWorkDays: membership.expectedWorkDays ?? null,
      trackingDisabledDays: membership.trackingDisabledDays ?? null,
      expectedWeeklyHours: fromNumericColumn(membership.expectedWeeklyHours),
      expectedDailyHours: fromNumericColumn(membership.expectedDailyHours),
      weeklyLimitHours: fromNumericColumn(membership.weeklyLimitHours),
      dailyLimitHours: fromNumericColumn(membership.dailyLimitHours),
      screenshotFrequencySeconds: membership.screenshotFrequencySeconds ?? null,
      canDeleteScreenshots: membership.canDeleteScreenshots ?? null,
      timesheetModifyTime: membership.timesheetModifyTime,
      timesheetRequireApproval: membership.timesheetRequireApproval,
      managesTeam: (membership.teamMemberships ?? []).some(
        (teamMembership) => teamMembership.isManager,
      ),
      personalSummaryEmails: membership.personalSummaryEmails ?? null,
      teamSummaryEmails: membership.teamSummaryEmails ?? null,
    };
  }

  /**
   * Admin-only bulk-reset: clears every Membership's `appUrlTracking`
   * override for this Organisation, so each one falls back to the org
   * default. Backs the "Apply to all" button on the Track apps & URLs
   * setting — one UPDATE rather than N PATCHes from the client.
   */
  /** "Apply to all" for the screenshot-deletion permission. */
  async resetAllScreenshotDeleteOverrides(
    organisationId: string,
    actorUserId: string,
  ): Promise<{ cleared: number }> {
    const result = await this.memberships
      .createQueryBuilder()
      .update(Membership)
      .set({ canDeleteScreenshots: null })
      .where('organisationId = :organisationId', { organisationId })
      .andWhere('"canDeleteScreenshots" IS NOT NULL')
      .execute();

    const cleared = result.affected ?? 0;
    if (cleared > 0) {
      await this.dataSource.transaction((manager) =>
        this.auditLogService.record(manager, {
          action: 'membership.screenshot_delete_overrides_reset',
          organisationId,
          actorUserId,
        }),
      );
    }
    return { cleared };
  }

  /** "Apply to all" for the Projects setting. */
  async resetAllProjectsEnabledOverrides(
    organisationId: string,
    actorUserId: string,
  ): Promise<{ cleared: number }> {
    const result = await this.memberships
      .createQueryBuilder()
      .update(Membership)
      .set({ projectsEnabled: null })
      .where('organisationId = :organisationId', { organisationId })
      .andWhere('"projectsEnabled" IS NOT NULL')
      .execute();

    const cleared = result.affected ?? 0;
    if (cleared > 0) {
      await this.dataSource.transaction((manager) =>
        this.auditLogService.record(manager, {
          action: 'membership.projects_overrides_reset',
          organisationId,
          actorUserId,
        }),
      );
    }
    return { cleared };
  }

  /** "Apply to all" for screenshot frequency. */
  async resetAllScreenshotFrequencyOverrides(
    organisationId: string,
    actorUserId: string,
  ): Promise<{ cleared: number }> {
    const result = await this.memberships
      .createQueryBuilder()
      .update(Membership)
      .set({ screenshotFrequencySeconds: null })
      .where('organisationId = :organisationId', { organisationId })
      .andWhere('"screenshotFrequencySeconds" IS NOT NULL')
      .execute();

    const cleared = result.affected ?? 0;
    if (cleared > 0) {
      await this.dataSource.transaction((manager) =>
        this.auditLogService.record(manager, {
          action: 'membership.screenshot_frequency_overrides_reset',
          organisationId,
          actorUserId,
        }),
      );
    }
    return { cleared };
  }

  /** "Apply to all" for Allowed apps — one UPDATE, as the app/URL reset. */
  async resetAllAllowedAppsOverrides(
    organisationId: string,
    actorUserId: string,
  ): Promise<{ cleared: number }> {
    const result = await this.memberships
      .createQueryBuilder()
      .update(Membership)
      .set({ allowedApps: null })
      .where('organisationId = :organisationId', { organisationId })
      .andWhere('allowedApps IS NOT NULL')
      .execute();

    const cleared = result.affected ?? 0;
    if (cleared > 0) {
      await this.dataSource.transaction((manager) =>
        this.auditLogService.record(manager, {
          action: 'membership.allowed_apps_overrides_reset',
          organisationId,
          actorUserId,
        }),
      );
      await this.timeEntriesService.stopEntriesDisallowedByApps(organisationId);
    }
    return { cleared };
  }

  /** The organisation's own "Record activity" default, before overrides. */
  private async organisationRecordsActivity(
    organisationId: string,
  ): Promise<boolean> {
    const organisation = await this.dataSource
      .getRepository(Organisation)
      .findOne({ where: { id: organisationId } });
    return resolveActivityTrackingEnabled(
      organisation?.settings?.activityTrackingEnabled as boolean | undefined,
      null,
    );
  }

  /**
   * Admin-only bulk-reset of every Membership's `activityTrackingEnabled`
   * override. Backs "Apply to all" on the Record activity setting — see
   * `resetAllAppUrlTrackingOverrides` for the shape this copies.
   */
  async resetAllActivityTrackingOverrides(
    organisationId: string,
    actorUserId: string,
  ): Promise<{ cleared: number }> {
    // Those kept on by their own override go off with it when the
    // organisation's default is off.
    if (!(await this.organisationRecordsActivity(organisationId))) {
      await this.memberships
        .createQueryBuilder()
        .update(Membership)
        .set({ activityTrackingOffSince: () => 'now()' })
        .where('organisationId = :organisationId', { organisationId })
        .andWhere('"activityTrackingEnabled" = true')
        .execute();
    }
    const result = await this.memberships
      .createQueryBuilder()
      .update(Membership)
      .set({ activityTrackingEnabled: null })
      .where('organisationId = :organisationId', { organisationId })
      .andWhere('"activityTrackingEnabled" IS NOT NULL')
      .execute();

    const cleared = result.affected ?? 0;
    if (cleared > 0) {
      await this.dataSource.transaction((manager) =>
        this.auditLogService.record(manager, {
          action: 'membership.activity_tracking_overrides_reset',
          organisationId,
          actorUserId,
          metadata: { cleared },
        }),
      );
    }

    return { cleared };
  }

  /** "Apply to all" for the "Members can see their own activity" setting —
   * clears every per-member override so each inherits the org default. */
  async resetAllCanViewOwnActivityOverrides(
    organisationId: string,
    actorUserId: string,
  ): Promise<{ cleared: number }> {
    const result = await this.memberships
      .createQueryBuilder()
      .update(Membership)
      .set({ canViewOwnActivity: null })
      .where('organisationId = :organisationId', { organisationId })
      .andWhere('"canViewOwnActivity" IS NOT NULL')
      .execute();

    const cleared = result.affected ?? 0;
    if (cleared > 0) {
      await this.dataSource.transaction((manager) =>
        this.auditLogService.record(manager, {
          action: 'membership.can_view_own_activity_overrides_reset',
          organisationId,
          actorUserId,
          metadata: { cleared },
        }),
      );
    }

    return { cleared };
  }

  async resetAllAppUrlTrackingOverrides(
    organisationId: string,
    actorUserId: string,
  ): Promise<{ cleared: number }> {
    const result = await this.memberships
      .createQueryBuilder()
      .update(Membership)
      .set({ appUrlTracking: null })
      .where('organisationId = :organisationId', { organisationId })
      .andWhere('appUrlTracking IS NOT NULL')
      .execute();

    const cleared = result.affected ?? 0;
    if (cleared > 0) {
      await this.dataSource.transaction((manager) =>
        this.auditLogService.record(manager, {
          action: 'membership.app_url_tracking_overrides_reset',
          organisationId,
          actorUserId,
          metadata: { cleared },
        }),
      );
    }

    return { cleared };
  }

  /**
   * Admin-only bulk-reset for Timesheets per-member overrides. Clears both
   * `timesheetModifyTime` and `timesheetRequireApproval` for every member
   * in this Organisation in one UPDATE — backs the "Apply to all" button
   * on the Modify time (manual time) setting.
   */
  async resetAllTimesheetOverrides(
    organisationId: string,
    actorUserId: string,
  ): Promise<{ cleared: number }> {
    const result = await this.memberships
      .createQueryBuilder()
      .update(Membership)
      .set({ timesheetModifyTime: null, timesheetRequireApproval: null })
      .where('organisationId = :organisationId', { organisationId })
      .andWhere(
        '(timesheetModifyTime IS NOT NULL OR timesheetRequireApproval IS NOT NULL)',
      )
      .execute();

    const cleared = result.affected ?? 0;
    if (cleared > 0) {
      await this.dataSource.transaction((manager) =>
        this.auditLogService.record(manager, {
          action: 'membership.timesheet_overrides_reset',
          organisationId,
          actorUserId,
          metadata: { cleared },
        }),
      );
    }

    return { cleared };
  }

  /** "Apply to all" for one of the summary email settings. */
  async resetAllSummaryEmailOverrides(
    organisationId: string,
    actorUserId: string,
    audience: SummaryAudience,
  ): Promise<{ cleared: number }> {
    const column =
      audience === 'personal' ? 'personalSummaryEmails' : 'teamSummaryEmails';
    const result = await this.memberships
      .createQueryBuilder()
      .update(Membership)
      .set({ [column]: null })
      .where('organisationId = :organisationId', { organisationId })
      .andWhere(`"${column}" IS NOT NULL`)
      .execute();

    const cleared = result.affected ?? 0;
    if (cleared > 0) {
      await this.dataSource.transaction((manager) =>
        this.auditLogService.record(manager, {
          action: 'membership.summary_email_overrides_reset',
          organisationId,
          actorUserId,
          metadata: { audience, cleared },
        }),
      );
    }

    return { cleared };
  }
}
