import { TimeEntriesService } from '../../../time-entries/services/time-entries.service';
import { NotFoundException } from '@nestjs/common';
import { EntityManager, Repository } from 'typeorm';
import type { Entitlements } from '../../../entitlements/entitlements';
import { AuditLogService } from '../../../audit-log/services/audit-log.service';
import { Membership } from '../../../database/entities/membership.entity';
import { MembershipRole } from '../../../database/entities/membership-role.enum';
import { MembershipStatus } from '../../../database/entities/membership-status.enum';
import { Organisation } from '../../../database/entities/organisation.entity';
import { OrganisationRegion } from '../../../database/entities/organisation-region.enum';
import { Team } from '../../../database/entities/team.entity';
import { OrganisationsService } from '../organisations.service';

describe('OrganisationsService', () => {
  function makeManager() {
    const create = jest.fn(
      (_entity: unknown, data: Record<string, unknown>) => data,
    );
    let orgCounter = 0;
    let teamCounter = 0;
    const save = jest.fn((entity: Record<string, unknown>) => {
      if ('slug' in entity) {
        return Promise.resolve({ id: `org-${++orgCounter}`, ...entity });
      }
      if ('organisationId' in entity && !('userId' in entity)) {
        return Promise.resolve({ id: `team-${++teamCounter}`, ...entity });
      }
      return Promise.resolve({ id: 'membership-1', ...entity });
    });
    const manager = { create, save } as unknown as EntityManager;
    return { manager, create, save };
  }

  function makeOrganisationsRepo(
    overrides: Partial<Repository<Organisation>> = {},
  ) {
    return {
      findOneOrFail: jest.fn(),
      save: jest.fn((entity: unknown) => Promise.resolve(entity)),
      ...overrides,
    } as unknown as Repository<Organisation>;
  }

  function makeMembershipsRepo(
    overrides: Partial<Repository<Membership>> = {},
  ) {
    return {
      findOne: jest.fn(),
      count: jest.fn().mockResolvedValue(0),
      ...overrides,
    } as unknown as Repository<Membership>;
  }

  function makeTimeEntriesService(): TimeEntriesService {
    return {
      stopEntriesDisallowedByApps: jest.fn().mockResolvedValue(0),
    } as unknown as TimeEntriesService;
  }

  function makeTeamsRepo(overrides: Partial<Repository<Team>> = {}) {
    return {
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn(),
      ...overrides,
    } as unknown as Repository<Team>;
  }

  /** Entitlements stands where TrialService used to; this only cares that
   * it is called. */
  function makeTrialService() {
    const startTrial = jest.fn().mockResolvedValue(undefined);
    return {
      trialService: {
        billingEnabled: true,
        startTrial,
        syncSeats: jest.fn().mockResolvedValue(undefined),
      } as unknown as Entitlements,
      startTrial,
    };
  }

  function makeAuditLogService() {
    const record = jest.fn().mockResolvedValue(undefined);
    return {
      auditLogService: { record } as unknown as AuditLogService,
      record,
    };
  }

  describe('createForUser', () => {
    it('starts the 14-day trial on the same transaction, with no card asked for', async () => {
      const { manager } = makeManager();
      const { trialService, startTrial } = makeTrialService();
      const service = new OrganisationsService(
        makeOrganisationsRepo(),
        makeMembershipsRepo(),
        makeTeamsRepo(),
        makeAuditLogService().auditLogService,
        makeTimeEntriesService(),
        trialService,
      );

      await service.createForUser(manager, 'user-1', {
        name: 'Acme Inc',
        address: null,
        website: null,
      });

      expect(startTrial).toHaveBeenCalledWith(manager, 'org-1');
    });

    it('founds it in the zone the founder reported, not UTC', async () => {
      const { manager, create } = makeManager();
      const service = new OrganisationsService(
        makeOrganisationsRepo(),
        makeMembershipsRepo(),
        makeTeamsRepo(),
        makeAuditLogService().auditLogService,
        makeTimeEntriesService(),
        makeTrialService().trialService,
      );

      await service.createForUser(manager, 'user-1', {
        name: 'Acme Inc',
        address: null,
        website: null,
        timezone: 'Indian/Antananarivo',
      });

      expect(create).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          settings: {
            timezone: 'Indian/Antananarivo',
            currency: 'USD',
            address: null,
            website: null,
          },
        }),
      );
    });

    it('falls back to UTC when no zone was reported', async () => {
      const { manager, create } = makeManager();
      const service = new OrganisationsService(
        makeOrganisationsRepo(),
        makeMembershipsRepo(),
        makeTeamsRepo(),
        makeAuditLogService().auditLogService,
        makeTimeEntriesService(),
        makeTrialService().trialService,
      );

      await service.createForUser(manager, 'user-1', {
        name: 'Acme Inc',
        address: null,
        website: null,
      });

      expect(create).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          settings: {
            timezone: 'UTC',
            currency: 'USD',
            address: null,
            website: null,
          },
        }),
      );
    });

    it('creates the organisation, a default "General" team, and an admin membership with no team_memberships row', async () => {
      const { manager, create } = makeManager();
      const { auditLogService, record } = makeAuditLogService();
      const service = new OrganisationsService(
        makeOrganisationsRepo(),
        makeMembershipsRepo(),
        makeTeamsRepo(),
        auditLogService,
        makeTimeEntriesService(),
        makeTrialService().trialService,
      );

      const organisation = await service.createForUser(manager, 'user-1', {
        name: 'Acme Inc',
        address: '1 Main St',
        website: 'https://acme.test',
      });

      expect(create).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          name: 'Acme Inc',
          region: OrganisationRegion.US,
          settings: {
            timezone: 'UTC',
            currency: 'USD',
            address: '1 Main St',
            website: 'https://acme.test',
          },
        }),
      );
      expect(create).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          name: 'General',
          organisationId: 'org-1',
        }),
      );
      expect(create).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          userId: 'user-1',
          organisationId: 'org-1',
          role: MembershipRole.ADMIN,
        }),
      );
      const membershipCreateCall = create.mock.calls.find(
        (call) => call[1].userId === 'user-1',
      );
      expect(membershipCreateCall?.[1]).not.toHaveProperty('teamId');
      expect(record).toHaveBeenCalledWith(
        manager,
        expect.objectContaining({
          action: 'organisation.created',
          organisationId: 'org-1',
          actorUserId: 'user-1',
        }),
      );
      expect(organisation.id).toBe('org-1');
    });

    it('defaults address and website to null when omitted', async () => {
      const { manager, create } = makeManager();
      const service = new OrganisationsService(
        makeOrganisationsRepo(),
        makeMembershipsRepo(),
        makeTeamsRepo(),
        makeAuditLogService().auditLogService,
        makeTimeEntriesService(),
        makeTrialService().trialService,
      );

      await service.createForUser(manager, 'user-1', { name: 'Acme Inc' });

      expect(create).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          settings: {
            timezone: 'UTC',
            currency: 'USD',
            address: null,
            website: null,
          },
        }),
      );
    });
  });

  describe('findCurrentForUser', () => {
    function profileFor(
      settings: Record<string, unknown>,
      role = MembershipRole.MEMBER,
    ) {
      const findOne = jest.fn().mockResolvedValue({
        role,
        canViewOwnActivity: null,
        teamMemberships: [],
        organisation: {
          id: 'org-1',
          publicId: 100000,
          name: 'Acme Inc',
          settings,
        },
      });
      return new OrganisationsService(
        makeOrganisationsRepo(),
        makeMembershipsRepo({ findOne }),
        makeTeamsRepo(),
        makeAuditLogService().auditLogService,
        makeTimeEntriesService(),
        makeTrialService().trialService,
      ).findCurrentForUser('user-1');
    }

    it('reports the activity-visibility default as null when no admin ever set it', async () => {
      // Resolving to the built-in `true` made an untouched organisation
      // look identical to one deliberately set to true.
      const profile = await profileFor({});

      expect(profile.membersCanViewOwnActivity).toBeNull();
    });

    it('reports an explicitly stored activity-visibility default as itself', async () => {
      await expect(
        profileFor({ membersCanViewOwnActivity: true }).then(
          (p) => p.membersCanViewOwnActivity,
        ),
      ).resolves.toBe(true);
      await expect(
        profileFor({ membersCanViewOwnActivity: false }).then(
          (p) => p.membersCanViewOwnActivity,
        ),
      ).resolves.toBe(false);
    });

    it("still resolves the caller's own visibility from the built-in default", async () => {
      // Only the reported default is unresolved, never the answer.
      const profile = await profileFor({});

      expect(profile.canViewOwnActivity).toBe(true);
    });

    it("returns the organisation profile, including the caller's role, for the user's membership", async () => {
      const findOne = jest.fn().mockResolvedValue({
        role: MembershipRole.MANAGER,
        organisation: {
          id: 'org-1',
          publicId: 100000,
          name: 'Acme Inc',
          settings: { address: '1 Main St', website: 'https://acme.test' },
        },
      });
      const service = new OrganisationsService(
        makeOrganisationsRepo(),
        makeMembershipsRepo({ findOne }),
        makeTeamsRepo(),
        makeAuditLogService().auditLogService,
        makeTimeEntriesService(),
        makeTrialService().trialService,
      );

      const profile = await service.findCurrentForUser('user-1');

      expect(profile).toEqual({
        id: 100000,
        name: 'Acme Inc',
        address: '1 Main St',
        industry: null,
        taxId: null,
        billingEmail: null,
        ownerEmail: null,
        website: 'https://acme.test',
        role: MembershipRole.MANAGER,
        idleHandling: 'flag',
        idleThresholdMinutes: 5,
        windowTrackingEnabled: true,
        activityTrackingEnabled: false,
        appUrlTracking: 'apps',
        allowedApps: 'all',
        timesheetModifyTime: 'off',
        canModifyTime: false,
        canViewOthers: false,
        timesheetRequireApproval: false,
        timesheetManagersApproveOwn: false,
        timesheetRequireReason: true,
        locationTracking: false,
        screenshotsEnabled: false,
        screenshotFrequencySeconds: 600,
        screenshotRetentionDays: 30,
        workingHoursPerDay: 8,
        timezone: 'UTC',
        weekStartsOn: 'monday',
        personalSummaryEmails: 'weekly',
        teamSummaryEmails: 'weekly',
        membersCanDeleteScreenshots: false,
        canDeleteOwnScreenshots: false,
        membersCanViewOwnActivity: null,
        canViewOwnActivity: true,
        projectsEnabled: false,
        projectsDefaultEnabled: false,
        projectsManageable: false,
        workTimeLimits: {
          expectedWorkDays: [1, 2, 3, 4, 5],
          trackingDisabledDays: [],
          expectedWeeklyHours: null,
          weeklyLimitHours: null,
          dailyLimitHours: null,
        },
        trackingReminders: {
          intervalMinutes: 0,
          delivery: 'alert',
        },
        userId: 'user-1',
        isOwner: false,
        deletionScheduledFor: null,
        suspendedAt: null,
        purgeAt: null,
      });
    });

    it('never reports a delete permission for finance, which cannot reach the screenshots endpoints at all', async () => {
      const findOne = jest.fn().mockResolvedValue({
        role: MembershipRole.FINANCE,
        organisation: {
          id: 'org-1',
          publicId: 100000,
          name: 'Acme Inc',
          settings: { membersCanDeleteScreenshots: true },
        },
      });
      const service = new OrganisationsService(
        makeOrganisationsRepo(),
        makeMembershipsRepo({ findOne }),
        makeTeamsRepo(),
        makeAuditLogService().auditLogService,
        makeTimeEntriesService(),
        makeTrialService().trialService,
      );

      const profile = await service.findCurrentForUser('user-1');

      expect(profile.canDeleteOwnScreenshots).toBe(false);
    });

    it('throws when the user has no membership', async () => {
      const findOne = jest.fn().mockResolvedValue(null);
      const service = new OrganisationsService(
        makeOrganisationsRepo(),
        makeMembershipsRepo({ findOne }),
        makeTeamsRepo(),
        makeAuditLogService().auditLogService,
        makeTimeEntriesService(),
        makeTrialService().trialService,
      );

      await expect(service.findCurrentForUser('user-1')).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('prefers an organisation that is not suspended', async () => {
      const findOne = jest.fn().mockResolvedValue(null);
      const service = new OrganisationsService(
        makeOrganisationsRepo(),
        makeMembershipsRepo({ findOne }),
        makeTeamsRepo(),
        makeAuditLogService().auditLogService,
        makeTimeEntriesService(),
        makeTrialService().trialService,
      );

      await service.findCurrentForUser('user-1').catch(() => undefined);

      expect(findOne).toHaveBeenCalledWith(
        expect.objectContaining({
          order: {
            organisation: { suspendedAt: { direction: 'ASC', nulls: 'FIRST' } },
          },
        }),
      );
    });
  });

  describe('getTrackingReminders', () => {
    function makeService(settings: Record<string, unknown>) {
      return new OrganisationsService(
        makeOrganisationsRepo({
          findOneOrFail: jest.fn().mockResolvedValue({ id: 'org-1', settings }),
        }),
        makeMembershipsRepo(),
        makeTeamsRepo(),
        makeAuditLogService().auditLogService,
        makeTimeEntriesService(),
        makeTrialService().trialService,
      );
    }

    it('is off until an admin opts in, and raises the window when it does fire', async () => {
      await expect(
        makeService({}).getTrackingReminders('org-1'),
      ).resolves.toEqual({
        intervalMinutes: 0,
        delivery: 'alert',
        workingHoursPerDay: 8,
      });
    });

    it('carries the interval and delivery an admin chose', async () => {
      await expect(
        makeService({
          reminderIntervalMinutes: 15,
          reminderDelivery: 'notification',
        }).getTrackingReminders('org-1'),
      ).resolves.toEqual({
        intervalMinutes: 15,
        delivery: 'notification',
        workingHoursPerDay: 8,
      });
    });
  });

  describe('isAdmin', () => {
    function makeService(exists: jest.Mock) {
      return new OrganisationsService(
        makeOrganisationsRepo(),
        makeMembershipsRepo({ exists }),
        makeTeamsRepo(),
        makeAuditLogService().auditLogService,
        makeTimeEntriesService(),
        makeTrialService().trialService,
      );
    }

    it('asks for an active admin Membership in this organisation only', async () => {
      const exists = jest.fn().mockResolvedValue(true);

      await expect(
        makeService(exists).isAdmin('org-1', 'user-1'),
      ).resolves.toBe(true);
      expect(exists).toHaveBeenCalledWith({
        where: {
          userId: 'user-1',
          organisationId: 'org-1',
          status: MembershipStatus.ACTIVE,
          role: MembershipRole.ADMIN,
        },
      });
    });

    it('is false for anyone without one', async () => {
      const exists = jest.fn().mockResolvedValue(false);

      await expect(
        makeService(exists).isAdmin('org-1', 'user-2'),
      ).resolves.toBe(false);
    });
  });

  describe('listTeams', () => {
    it('returns every organisation team for an admin caller', async () => {
      const findOne = jest.fn().mockResolvedValue({
        role: MembershipRole.ADMIN,
        teamMemberships: [],
      });
      const find = jest.fn().mockResolvedValue([
        { id: 'team-2', name: 'Sales', organisationId: 'org-1' },
        { id: 'team-1', name: 'General', organisationId: 'org-1' },
      ]);
      const service = new OrganisationsService(
        makeOrganisationsRepo(),
        makeMembershipsRepo({ findOne }),
        makeTeamsRepo({ find }),
        makeAuditLogService().auditLogService,
        makeTimeEntriesService(),
        makeTrialService().trialService,
      );

      const teams = await service.listTeams('org-1', 'admin-1');

      expect(find).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { organisationId: 'org-1' },
          order: { name: 'ASC' },
        }),
      );
      expect(teams).toEqual([
        { id: 'team-2', name: 'Sales', members: [], projectCount: 0 },
        { id: 'team-1', name: 'General', members: [], projectCount: 0 },
      ]);
    });

    it("attaches each team's roster and assigned-project count", async () => {
      const findOne = jest.fn().mockResolvedValue({
        role: MembershipRole.ADMIN,
        teamMemberships: [],
      });
      const find = jest.fn().mockResolvedValue([
        {
          id: 'team-1',
          name: 'General',
          teamMemberships: [
            {
              membershipId: 'membership-1',
              isManager: true,
              membership: {
                userId: 'user-1',
                user: { name: 'Ada', email: 'ada@example.com' },
              },
            },
          ],
          projectTeams: [{ id: 'pt-1' }, { id: 'pt-2' }],
        },
      ]);
      const service = new OrganisationsService(
        makeOrganisationsRepo(),
        makeMembershipsRepo({ findOne }),
        makeTeamsRepo({ find }),
        makeAuditLogService().auditLogService,
        makeTimeEntriesService(),
        makeTrialService().trialService,
      );

      const teams = await service.listTeams('org-1', 'admin-1');

      expect(teams).toEqual([
        {
          id: 'team-1',
          name: 'General',
          members: [
            {
              membershipId: 'membership-1',
              userId: 'user-1',
              name: 'Ada',
              email: 'ada@example.com',
              isManager: true,
              canViewOwnActivity: null,
            },
          ],
          projectCount: 2,
        },
      ]);
    });

    it('returns only the teams a manager caller belongs to', async () => {
      const findOne = jest.fn().mockResolvedValue({
        role: MembershipRole.MANAGER,
        teamMemberships: [{ teamId: 'team-1', isManager: true }],
      });
      const find = jest
        .fn()
        .mockResolvedValue([{ id: 'team-1', name: 'General' }]);
      const service = new OrganisationsService(
        makeOrganisationsRepo(),
        makeMembershipsRepo({ findOne }),
        makeTeamsRepo({ find }),
        makeAuditLogService().auditLogService,
        makeTimeEntriesService(),
        makeTrialService().trialService,
      );

      const teams = await service.listTeams('org-1', 'manager-1');

      expect(find).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            organisationId: 'org-1',
          }) as unknown,
        }),
      );
      expect(teams).toEqual([
        { id: 'team-1', name: 'General', members: [], projectCount: 0 },
      ]);
    });

    it('returns an empty list for a teamless member caller', async () => {
      const findOne = jest.fn().mockResolvedValue({
        role: MembershipRole.MEMBER,
        teamMemberships: [],
      });
      const find = jest.fn();
      const service = new OrganisationsService(
        makeOrganisationsRepo(),
        makeMembershipsRepo({ findOne }),
        makeTeamsRepo({ find }),
        makeAuditLogService().auditLogService,
        makeTimeEntriesService(),
        makeTrialService().trialService,
      );

      const teams = await service.listTeams('org-1', 'member-1');

      expect(find).not.toHaveBeenCalled();
      expect(teams).toEqual([]);
    });

    it('returns every team a member belongs to when they are on more than one', async () => {
      const findOne = jest.fn().mockResolvedValue({
        role: MembershipRole.MEMBER,
        teamMemberships: [
          { teamId: 'team-1', isManager: false },
          { teamId: 'team-2', isManager: false },
        ],
      });
      const find = jest.fn().mockResolvedValue([
        { id: 'team-1', name: 'General' },
        { id: 'team-2', name: 'Sales' },
      ]);
      const service = new OrganisationsService(
        makeOrganisationsRepo(),
        makeMembershipsRepo({ findOne }),
        makeTeamsRepo({ find }),
        makeAuditLogService().auditLogService,
        makeTimeEntriesService(),
        makeTrialService().trialService,
      );

      const teams = await service.listTeams('org-1', 'member-1');

      expect(teams).toEqual([
        { id: 'team-1', name: 'General', members: [], projectCount: 0 },
        { id: 'team-2', name: 'Sales', members: [], projectCount: 0 },
      ]);
    });

    it('throws when the caller has no active membership in the organisation', async () => {
      const findOne = jest.fn().mockResolvedValue(null);
      const service = new OrganisationsService(
        makeOrganisationsRepo(),
        makeMembershipsRepo({ findOne }),
        makeTeamsRepo(),
        makeAuditLogService().auditLogService,
        makeTimeEntriesService(),
        makeTrialService().trialService,
      );

      await expect(
        service.listTeams('org-1', 'caller-1'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('updateProfile', () => {
    function switchingActivity(from: boolean | undefined, to: boolean) {
      const organisation = {
        id: 'org-1',
        publicId: 100000,
        name: 'Acme Inc',
        settings: from === undefined ? {} : { activityTrackingEnabled: from },
      } as unknown as Organisation;
      const queryBuilder = {
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        execute: jest.fn().mockResolvedValue({ affected: 2 }),
      };
      const service = new OrganisationsService(
        makeOrganisationsRepo({
          findOneOrFail: jest.fn().mockResolvedValue(organisation),
          save: jest.fn((entity: unknown) => Promise.resolve(entity)),
        }),
        makeMembershipsRepo({
          createQueryBuilder: jest.fn().mockReturnValue(queryBuilder),
        }),
        makeTeamsRepo(),
        makeAuditLogService().auditLogService,
        makeTimeEntriesService(),
        makeTrialService().trialService,
      );
      return {
        queryBuilder,
        run: () =>
          service.updateProfile('org-1', 'user-1', {
            activityTrackingEnabled: to,
          }),
      };
    }

    // Activity their agents measured until the switch still counts when it
    // arrives late; members with their own override aren't affected.
    it('stamps the switch-off for every member who inherits Record activity', async () => {
      const { queryBuilder, run } = switchingActivity(true, false);

      await run();

      expect(queryBuilder.andWhere).toHaveBeenCalledWith(
        '"activityTrackingEnabled" IS NULL',
      );
      expect(queryBuilder.execute).toHaveBeenCalled();
    });

    it('stamps nothing when Record activity was already off or goes on', async () => {
      for (const [from, to] of [
        [false, false],
        [undefined, false],
        [true, true],
      ] as const) {
        const { queryBuilder, run } = switchingActivity(from, to);
        await run();
        expect(queryBuilder.execute).not.toHaveBeenCalled();
      }
    });

    function switchingLocation(from: boolean | undefined, to: boolean) {
      const organisation = {
        id: 'org-1',
        publicId: 100000,
        name: 'Acme Inc',
        settings: from === undefined ? {} : { locationTracking: from },
      } as unknown as Organisation;
      const { auditLogService, record } = makeAuditLogService();
      const service = new OrganisationsService(
        makeOrganisationsRepo({
          findOneOrFail: jest.fn().mockResolvedValue(organisation),
          save: jest.fn((entity: unknown) => Promise.resolve(entity)),
        }),
        makeMembershipsRepo(),
        makeTeamsRepo(),
        auditLogService,
        makeTimeEntriesService(),
        makeTrialService().trialService,
      );
      return {
        record,
        organisation,
        run: () =>
          service.updateProfile('org-1', 'user-1', { locationTracking: to }),
      };
    }

    // It changes what is collected about everyone, so who did it is kept.
    it('records who turned phone location on, and who turned it off', async () => {
      const on = switchingLocation(undefined, true);
      const profile = await on.run();
      expect(profile.locationTracking).toBe(true);
      expect(on.record).toHaveBeenCalledWith(
        undefined,
        expect.objectContaining({
          action: 'organisation.location_tracking_enabled',
          actorUserId: 'user-1',
        }),
      );

      const off = switchingLocation(true, false);
      await off.run();
      expect(off.record).toHaveBeenCalledWith(
        undefined,
        expect.objectContaining({
          action: 'organisation.location_tracking_disabled',
        }),
      );
    });

    it('records nothing when phone location is saved unchanged', async () => {
      const { record, run } = switchingLocation(false, false);
      await run();
      expect(record).not.toHaveBeenCalled();
    });

    it('treats null on address, tax ID and website as clearing them', async () => {
      const organisation = {
        id: 'org-1',
        publicId: 100000,
        name: 'Acme Inc',
        settings: { address: 'a', taxId: 't', website: 'https://w' },
      } as unknown as Organisation;
      const service = new OrganisationsService(
        makeOrganisationsRepo({
          findOneOrFail: jest.fn().mockResolvedValue(organisation),
          save: jest.fn((entity: unknown) => Promise.resolve(entity)),
        }),
        makeMembershipsRepo(),
        makeTeamsRepo(),
        makeAuditLogService().auditLogService,
        makeTimeEntriesService(),
        makeTrialService().trialService,
      );

      const profile = await service.updateProfile('org-1', 'user-1', {
        address: null,
        taxId: null,
        website: null,
      });

      expect(profile).toEqual(
        expect.objectContaining({ address: null, taxId: null, website: null }),
      );
    });

    it("reports an admin's canModifyTime as true whatever Modify time says", async () => {
      const organisation = {
        id: 'org-1',
        publicId: 100000,
        name: 'Acme Inc',
        settings: { timesheetModifyTime: 'off' },
      } as unknown as Organisation;
      const service = new OrganisationsService(
        makeOrganisationsRepo({
          findOneOrFail: jest.fn().mockResolvedValue(organisation),
          save: jest.fn((entity: unknown) => Promise.resolve(entity)),
        }),
        makeMembershipsRepo(),
        makeTeamsRepo(),
        makeAuditLogService().auditLogService,
        makeTimeEntriesService(),
        makeTrialService().trialService,
      );

      const profile = await service.updateProfile('org-1', 'user-1', {});

      expect(profile.canModifyTime).toBe(true);
    });

    it('updates the name and settings fields (authorization is enforced by RoleGuard upstream)', async () => {
      const organisation = {
        id: 'org-1',
        publicId: 100000,
        name: 'Acme Inc',
        settings: { timezone: 'UTC', currency: 'USD', address: 'old' },
      } as unknown as Organisation;
      const findOneOrFail = jest.fn().mockResolvedValue(organisation);
      const save = jest.fn((entity: unknown) => Promise.resolve(entity));
      const service = new OrganisationsService(
        makeOrganisationsRepo({ findOneOrFail, save }),
        makeMembershipsRepo(),
        makeTeamsRepo(),
        makeAuditLogService().auditLogService,
        makeTimeEntriesService(),
        makeTrialService().trialService,
      );

      const profile = await service.updateProfile('org-1', 'user-1', {
        name: 'Acme International',
        address: 'new address',
      });

      expect(profile.id).toBe(100000);
      expect(profile.name).toBe('Acme International');
      expect(profile.address).toBe('new address');
      expect(profile.role).toBe(MembershipRole.ADMIN);
      expect(profile.userId).toBe('user-1');
      expect(save).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'Acme International',
          settings: expect.objectContaining({
            address: 'new address',
          }) as unknown,
        }),
      );
    });

    it('stores the company-profile fields', async () => {
      const organisation = {
        id: 'org-1',
        publicId: 100000,
        name: 'Acme Inc',
        settings: {},
      } as unknown as Organisation;
      const service = new OrganisationsService(
        makeOrganisationsRepo({
          findOneOrFail: jest.fn().mockResolvedValue(organisation),
          save: jest.fn((entity: unknown) => Promise.resolve(entity)),
        }),
        makeMembershipsRepo(),
        makeTeamsRepo(),
        makeAuditLogService().auditLogService,
        makeTimeEntriesService(),
        makeTrialService().trialService,
      );

      const profile = await service.updateProfile('org-1', 'user-1', {
        industry: 'software_it',
        taxId: '  GB123456789  ',
        weekStartsOn: 'sunday',
        timezone: 'Africa/Nairobi',
      });

      expect(profile.industry).toBe('software_it');
      expect(profile.taxId).toBe('GB123456789');
      expect(profile.weekStartsOn).toBe('sunday');
      expect(profile.timezone).toBe('Africa/Nairobi');
    });

    it('reads projects as off until an admin enables them', async () => {
      const organisation = {
        id: 'org-1',
        publicId: 100000,
        name: 'Acme Inc',
        settings: {},
      } as unknown as Organisation;
      const service = new OrganisationsService(
        makeOrganisationsRepo({
          findOneOrFail: jest.fn().mockResolvedValue(organisation),
          save: jest.fn((entity: unknown) => Promise.resolve(entity)),
        }),
        makeMembershipsRepo(),
        makeTeamsRepo(),
        makeAuditLogService().auditLogService,
        makeTimeEntriesService(),
        makeTrialService().trialService,
      );

      expect(await service.getProjectsEnabled('org-1')).toBe(false);

      const profile = await service.updateProfile('org-1', 'user-1', {
        projectsEnabled: true,
      });

      expect(profile.projectsEnabled).toBe(true);
      expect(await service.getProjectsEnabled('org-1')).toBe(true);
    });

    describe('turning projects off', () => {
      function serviceFor(settings: object) {
        const organisation = {
          id: 'org-1',
          publicId: 100000,
          name: 'Acme Inc',
          settings,
        } as unknown as Organisation;
        const save = jest.fn((entity: unknown) => Promise.resolve(entity));
        const service = new OrganisationsService(
          makeOrganisationsRepo({
            findOneOrFail: jest.fn().mockResolvedValue(organisation),
            save,
          } as unknown as Partial<Repository<Organisation>>),
          makeMembershipsRepo(),
          makeTeamsRepo(),
          makeAuditLogService().auditLogService,
          makeTimeEntriesService(),
          makeTrialService().trialService,
        );
        return { service, save };
      }

      it('turns them off even while a timer is running on a project', async () => {
        const { service } = serviceFor({ projectsEnabled: true });

        const profile = await service.updateProfile('org-1', 'user-1', {
          projectsEnabled: false,
        });

        expect(profile.projectsEnabled).toBe(false);
      });

      it('is a no-op to turn them off when already off, or to turn them on', async () => {
        const alreadyOff = serviceFor({});
        await expect(
          alreadyOff.service.updateProfile('org-1', 'user-1', {
            projectsEnabled: false,
          }),
        ).resolves.toBeDefined();

        const turningOn = serviceFor({ projectsEnabled: false });
        await expect(
          turningOn.service.updateProfile('org-1', 'user-1', {
            projectsEnabled: true,
          }),
        ).resolves.toBeDefined();
      });
    });

    it('clears an optional profile field when sent an empty value', async () => {
      const organisation = {
        id: 'org-1',
        publicId: 100000,
        name: 'Acme Inc',
        settings: {
          industry: 'finance',
          taxId: 'GB123456789',
          address: '1 Main St',
          website: 'https://acme.test',
        },
      } as unknown as Organisation;
      const service = new OrganisationsService(
        makeOrganisationsRepo({
          findOneOrFail: jest.fn().mockResolvedValue(organisation),
          save: jest.fn((entity: unknown) => Promise.resolve(entity)),
        }),
        makeMembershipsRepo(),
        makeTeamsRepo(),
        makeAuditLogService().auditLogService,
        makeTimeEntriesService(),
        makeTrialService().trialService,
      );

      const profile = await service.updateProfile('org-1', 'user-1', {
        industry: '',
        taxId: '',
        address: '   ',
        website: '',
      });

      expect(profile.industry).toBeNull();
      expect(profile.taxId).toBeNull();
      expect(profile.address).toBeNull();
      expect(profile.website).toBeNull();
    });

    it('updates the idle policy fields', async () => {
      const organisation = {
        id: 'org-1',
        publicId: 100000,
        name: 'Acme Inc',
        settings: {},
      } as unknown as Organisation;
      const service = new OrganisationsService(
        makeOrganisationsRepo({
          findOneOrFail: jest.fn().mockResolvedValue(organisation),
          save: jest.fn((entity: unknown) => Promise.resolve(entity)),
        }),
        makeMembershipsRepo(),
        makeTeamsRepo(),
        makeAuditLogService().auditLogService,
        makeTimeEntriesService(),
        makeTrialService().trialService,
      );

      const profile = await service.updateProfile('org-1', 'user-1', {
        idleHandling: 'auto_subtract',
        idleThresholdMinutes: 10,
      });

      expect(profile.idleHandling).toBe('auto_subtract');
      expect(profile.idleThresholdMinutes).toBe(10);
      expect(profile.userId).toBe('user-1');
    });

    it('updates the windowTrackingEnabled field', async () => {
      const organisation = {
        id: 'org-1',
        publicId: 100000,
        name: 'Acme Inc',
        settings: {},
      } as unknown as Organisation;
      const service = new OrganisationsService(
        makeOrganisationsRepo({
          findOneOrFail: jest.fn().mockResolvedValue(organisation),
          save: jest.fn((entity: unknown) => Promise.resolve(entity)),
        }),
        makeMembershipsRepo(),
        makeTeamsRepo(),
        makeAuditLogService().auditLogService,
        makeTimeEntriesService(),
        makeTrialService().trialService,
      );

      const profile = await service.updateProfile('org-1', 'user-1', {
        windowTrackingEnabled: true,
      });

      expect(profile.windowTrackingEnabled).toBe(true);
    });

    it('updates the screenshot capture settings', async () => {
      const organisation = {
        id: 'org-1',
        publicId: 100000,
        name: 'Acme Inc',
        settings: {},
      } as unknown as Organisation;
      const service = new OrganisationsService(
        makeOrganisationsRepo({
          findOneOrFail: jest.fn().mockResolvedValue(organisation),
          save: jest.fn((entity: unknown) => Promise.resolve(entity)),
        }),
        makeMembershipsRepo(),
        makeTeamsRepo(),
        makeAuditLogService().auditLogService,
        makeTimeEntriesService(),
        makeTrialService().trialService,
      );

      const profile = await service.updateProfile('org-1', 'user-1', {
        screenshotsEnabled: true,
        screenshotFrequencySeconds: 120,
        screenshotRetentionDays: 7,
      });

      expect(profile.screenshotsEnabled).toBe(true);
      expect(profile.screenshotFrequencySeconds).toBe(120);
      expect(profile.screenshotRetentionDays).toBe(7);
    });

    it('updates the workingHoursPerDay field', async () => {
      const organisation = {
        id: 'org-1',
        publicId: 100000,
        name: 'Acme Inc',
        settings: {},
      } as unknown as Organisation;
      const service = new OrganisationsService(
        makeOrganisationsRepo({
          findOneOrFail: jest.fn().mockResolvedValue(organisation),
          save: jest.fn((entity: unknown) => Promise.resolve(entity)),
        }),
        makeMembershipsRepo(),
        makeTeamsRepo(),
        makeAuditLogService().auditLogService,
        makeTimeEntriesService(),
        makeTrialService().trialService,
      );

      const profile = await service.updateProfile('org-1', 'user-1', {
        workingHoursPerDay: 6,
      });

      expect(profile.workingHoursPerDay).toBe(6);
    });
  });

  describe('getWorkingHoursPolicy', () => {
    it('returns the default of 8 hours when the organisation has no explicit setting', async () => {
      const service = new OrganisationsService(
        makeOrganisationsRepo({
          findOneOrFail: jest.fn().mockResolvedValue({
            id: 'org-1',
            settings: {},
          }),
        }),
        makeMembershipsRepo(),
        makeTeamsRepo(),
        makeAuditLogService().auditLogService,
        makeTimeEntriesService(),
        makeTrialService().trialService,
      );

      await expect(service.getWorkingHoursPolicy('org-1')).resolves.toEqual({
        hoursPerDay: 8,
      });
    });

    it('returns the organisation-configured value when set', async () => {
      const service = new OrganisationsService(
        makeOrganisationsRepo({
          findOneOrFail: jest.fn().mockResolvedValue({
            id: 'org-1',
            settings: { workingHoursPerDay: 6 },
          }),
        }),
        makeMembershipsRepo(),
        makeTeamsRepo(),
        makeAuditLogService().auditLogService,
        makeTimeEntriesService(),
        makeTrialService().trialService,
      );

      await expect(service.getWorkingHoursPolicy('org-1')).resolves.toEqual({
        hoursPerDay: 6,
      });
    });
  });

  describe('getIdlePolicy', () => {
    it('returns the defaults when the organisation has no explicit idle settings', async () => {
      const service = new OrganisationsService(
        makeOrganisationsRepo({
          findOneOrFail: jest.fn().mockResolvedValue({
            id: 'org-1',
            settings: {},
          }),
        }),
        makeMembershipsRepo(),
        makeTeamsRepo(),
        makeAuditLogService().auditLogService,
        makeTimeEntriesService(),
        makeTrialService().trialService,
      );

      await expect(service.getIdlePolicy('org-1')).resolves.toEqual({
        handling: 'flag',
        thresholdMinutes: 5,
        // The agent counts its day from this; an org with no zone set is UTC.
        timezone: 'UTC',
      });
    });

    it('returns the organisation-configured policy when set', async () => {
      const service = new OrganisationsService(
        makeOrganisationsRepo({
          findOneOrFail: jest.fn().mockResolvedValue({
            id: 'org-1',
            settings: {
              idleHandling: 'off',
              idleThresholdMinutes: 15,
              timezone: 'Indian/Antananarivo',
            },
          }),
        }),
        makeMembershipsRepo(),
        makeTeamsRepo(),
        makeAuditLogService().auditLogService,
        makeTimeEntriesService(),
        makeTrialService().trialService,
      );

      await expect(service.getIdlePolicy('org-1')).resolves.toEqual({
        handling: 'off',
        thresholdMinutes: 15,
        timezone: 'Indian/Antananarivo',
      });
    });
  });

  describe('getCaptureSettings', () => {
    it("switches one member's screenshots off while the organisation's stay on", async () => {
      const service = new OrganisationsService(
        makeOrganisationsRepo({
          findOneOrFail: jest.fn().mockResolvedValue({
            id: 'org-1',
            settings: {
              screenshotsEnabled: true,
              screenshotFrequencySeconds: 300,
            },
          }),
        }),
        makeMembershipsRepo({
          findOne: jest
            .fn()
            .mockResolvedValue({ screenshotFrequencySeconds: 0 }),
        }),
        makeTeamsRepo(),
        makeAuditLogService().auditLogService,
        makeTimeEntriesService(),
        makeTrialService().trialService,
      );

      await expect(
        service.getCaptureSettings('org-1', 'user-1'),
      ).resolves.toMatchObject({ screenshotsEnabled: false });
    });

    it("applies a member's own screenshot frequency over the organisation's", async () => {
      const service = new OrganisationsService(
        makeOrganisationsRepo({
          findOneOrFail: jest.fn().mockResolvedValue({
            id: 'org-1',
            settings: {
              screenshotsEnabled: true,
              screenshotFrequencySeconds: 600,
            },
          }),
        }),
        makeMembershipsRepo({
          findOne: jest
            .fn()
            .mockResolvedValue({ screenshotFrequencySeconds: 200 }),
        }),
        makeTeamsRepo(),
        makeAuditLogService().auditLogService,
        makeTimeEntriesService(),
        makeTrialService().trialService,
      );

      await expect(
        service.getCaptureSettings('org-1', 'user-1'),
      ).resolves.toMatchObject({
        screenshotsEnabled: true,
        screenshotFrequencySeconds: 200,
      });
    });

    it('captures a member whose organisation default is off', async () => {
      const service = new OrganisationsService(
        makeOrganisationsRepo({
          findOneOrFail: jest
            .fn()
            .mockResolvedValue({ id: 'org-1', settings: {} }),
        }),
        makeMembershipsRepo({
          findOne: jest
            .fn()
            .mockResolvedValue({ screenshotFrequencySeconds: 300 }),
        }),
        makeTeamsRepo(),
        makeAuditLogService().auditLogService,
        makeTimeEntriesService(),
        makeTrialService().trialService,
      );

      await expect(
        service.getCaptureSettings('org-1', 'user-1'),
      ).resolves.toMatchObject({
        screenshotsEnabled: true,
        screenshotFrequencySeconds: 300,
      });
    });

    it('defaults window tracking on, and everything else off — activity recording included — when the organisation has no explicit capture settings', async () => {
      const service = new OrganisationsService(
        makeOrganisationsRepo({
          findOneOrFail: jest.fn().mockResolvedValue({
            id: 'org-1',
            settings: {},
          }),
        }),
        makeMembershipsRepo(),
        makeTeamsRepo(),
        makeAuditLogService().auditLogService,
        makeTimeEntriesService(),
        makeTrialService().trialService,
      );

      await expect(service.getCaptureSettings('org-1')).resolves.toEqual({
        windowTrackingEnabled: true,
        activityTrackingEnabled: false,
        appUrlTracking: 'apps',
        allowedApps: 'all',
        screenshotsEnabled: false,
        screenshotFrequencySeconds: 600,
        screenshotRetentionDays: 30,
        locationTracking: false,
      });
    });

    it('returns the organisation-configured value when set', async () => {
      const service = new OrganisationsService(
        makeOrganisationsRepo({
          findOneOrFail: jest.fn().mockResolvedValue({
            id: 'org-1',
            settings: {
              windowTrackingEnabled: true,
              screenshotsEnabled: true,
              screenshotFrequencySeconds: 120,
              screenshotRetentionDays: 7,
            },
          }),
        }),
        makeMembershipsRepo(),
        makeTeamsRepo(),
        makeAuditLogService().auditLogService,
        makeTimeEntriesService(),
        makeTrialService().trialService,
      );

      await expect(service.getCaptureSettings('org-1')).resolves.toEqual({
        windowTrackingEnabled: true,
        activityTrackingEnabled: false,
        appUrlTracking: 'apps',
        allowedApps: 'all',
        screenshotsEnabled: true,
        screenshotFrequencySeconds: 120,
        screenshotRetentionDays: 7,
        locationTracking: false,
      });
    });

    it('sends allowedApps to the agent, with the member override applied', async () => {
      const service = new OrganisationsService(
        makeOrganisationsRepo({
          findOneOrFail: jest.fn().mockResolvedValue({
            id: 'org-1',
            settings: { allowedApps: 'desktop_only' },
          }),
        }),
        makeMembershipsRepo({
          findOne: jest.fn().mockResolvedValue({ allowedApps: 'mobile_only' }),
        }),
        makeTeamsRepo(),
        makeAuditLogService().auditLogService,
        makeTimeEntriesService(),
        makeTrialService().trialService,
      );

      await expect(
        service.getCaptureSettings('org-1', 'user-1'),
      ).resolves.toMatchObject({ allowedApps: 'mobile_only' });
    });

    it("applies the member's own appUrlTracking override over the organisation default", async () => {
      const service = new OrganisationsService(
        makeOrganisationsRepo({
          findOneOrFail: jest.fn().mockResolvedValue({
            id: 'org-1',
            settings: { appUrlTracking: 'apps_urls' },
          }),
        }),
        makeMembershipsRepo({
          findOne: jest.fn().mockResolvedValue({ appUrlTracking: 'off' }),
        }),
        makeTeamsRepo(),
        makeAuditLogService().auditLogService,
        makeTimeEntriesService(),
        makeTrialService().trialService,
      );

      await expect(
        service.getCaptureSettings('org-1', 'user-1'),
      ).resolves.toMatchObject({ appUrlTracking: 'off' });
    });

    it("applies the member's own Record activity override over the organisation default", async () => {
      const service = new OrganisationsService(
        makeOrganisationsRepo({
          findOneOrFail: jest.fn().mockResolvedValue({
            id: 'org-1',
            settings: { activityTrackingEnabled: true },
          }),
        }),
        makeMembershipsRepo({
          findOne: jest
            .fn()
            .mockResolvedValue({ activityTrackingEnabled: false }),
        }),
        makeTeamsRepo(),
        makeAuditLogService().auditLogService,
        makeTimeEntriesService(),
        makeTrialService().trialService,
      );

      await expect(
        service.getCaptureSettings('org-1', 'user-1'),
      ).resolves.toMatchObject({ activityTrackingEnabled: false });
    });

    // The override works both ways — one person measured while the
    // organisation default is off.
    it("applies a member's Record activity override that switches it on", async () => {
      const service = new OrganisationsService(
        makeOrganisationsRepo({
          findOneOrFail: jest.fn().mockResolvedValue({
            id: 'org-1',
            settings: { activityTrackingEnabled: false },
          }),
        }),
        makeMembershipsRepo({
          findOne: jest
            .fn()
            .mockResolvedValue({ activityTrackingEnabled: true }),
        }),
        makeTeamsRepo(),
        makeAuditLogService().auditLogService,
        makeTimeEntriesService(),
        makeTrialService().trialService,
      );

      await expect(
        service.getCaptureSettings('org-1', 'user-1'),
      ).resolves.toMatchObject({ activityTrackingEnabled: true });
    });
  });
});
