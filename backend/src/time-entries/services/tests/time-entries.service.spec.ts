import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import {
  Between,
  EntityManager,
  IsNull,
  MoreThan,
  FindOperator,
  type FindOneOptions,
  type FindOptionsWhere,
  Not,
  Repository,
} from 'typeorm';
import { AuditLogService } from '../../../audit-log/services/audit-log.service';
import { CaptureCleanupService } from '../../../captures/services/capture-cleanup.service';
import type { PrunedCaptures } from '../../../captures/services/capture-cleanup.service';
import { ActivitySample } from '../../../database/entities/activity-sample.entity';
import { Membership } from '../../../database/entities/membership.entity';
import { Organisation } from '../../../database/entities/organisation.entity';
import { MembershipRole } from '../../../database/entities/membership-role.enum';
import { Project } from '../../../database/entities/project.entity';
import { ProjectMembership } from '../../../database/entities/project-membership.entity';
import { ProjectMembershipRole } from '../../../database/entities/project-membership-role.enum';
import { ProjectTeam } from '../../../database/entities/project-team.entity';
import { Task } from '../../../database/entities/task.entity';
import { TimeEntry } from '../../../database/entities/time-entry.entity';
import { TimeEntryPause } from '../../../database/entities/time-entry-pause.entity';
import { TimeEntrySource } from '../../../database/entities/time-entry-source.enum';
import { TimeEntryType } from '../../../database/entities/time-entry-type.enum';
import { TimeEntriesService } from '../time-entries.service';
import type { TimeEntrySummary } from '../time-entries.service';

describe('TimeEntriesService', () => {
  function makeTimeEntriesRepo(overrides: Partial<Repository<TimeEntry>> = {}) {
    return {
      findOne: jest.fn().mockResolvedValue(null),
      find: jest.fn().mockResolvedValue([]),
      create: jest.fn((input: Partial<TimeEntry>) => input as TimeEntry),
      save: jest.fn((input: Partial<TimeEntry>) =>
        Promise.resolve({ id: 'entry-1', ...input } as TimeEntry),
      ),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      // The abandoned-entry closer joins Device from here; nothing abandoned
      // unless a test says so.
      createQueryBuilder: jest.fn(() => ({
        innerJoin: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        select: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        take: jest.fn().mockReturnThis(),
        getRawAndEntities: jest
          .fn()
          .mockResolvedValue({ entities: [], raw: [] }),
      })),
      ...overrides,
    } as unknown as Repository<TimeEntry>;
  }

  function makeTimeEntryPausesRepo(
    overrides: Partial<Repository<TimeEntryPause>> = {},
  ) {
    return {
      findOne: jest.fn().mockResolvedValue(null),
      find: jest.fn().mockResolvedValue([]),
      create: jest.fn(
        (input: Partial<TimeEntryPause>) => input as TimeEntryPause,
      ),
      save: jest.fn((input: Partial<TimeEntryPause>) =>
        Promise.resolve({ id: 'pause-1', ...input } as TimeEntryPause),
      ),
      ...overrides,
    } as unknown as Repository<TimeEntryPause>;
  }

  function makeMembershipsRepo(
    overrides: Partial<Repository<Membership>> = {},
  ) {
    return {
      findOne: jest
        .fn()
        .mockResolvedValue({ id: 'm-1', role: MembershipRole.MEMBER }),
      ...overrides,
    } as unknown as Repository<Membership>;
  }

  function makeProjectMembershipsRepo(
    overrides: Partial<Repository<ProjectMembership>> = {},
  ) {
    return {
      findOne: jest.fn().mockResolvedValue({ id: 'pm-1' }),
      ...overrides,
    } as unknown as Repository<ProjectMembership>;
  }

  function makeProjectTeamsRepo(getOne = jest.fn().mockResolvedValue(null)) {
    const queryBuilder = {
      innerJoin: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      getOne,
    };
    return {
      createQueryBuilder: jest.fn().mockReturnValue(queryBuilder),
    } as unknown as Repository<ProjectTeam>;
  }

  function makeProjectsRepo(overrides: Partial<Repository<Project>> = {}) {
    return {
      findOne: jest.fn().mockResolvedValue(baseProject),
      ...overrides,
    } as unknown as Repository<Project>;
  }

  function makeTasksRepo(overrides: Partial<Repository<Task>> = {}) {
    return {
      findOne: jest.fn().mockResolvedValue(null),
      ...overrides,
    } as unknown as Repository<Task>;
  }

  function makeDataSource() {
    const save = jest.fn().mockResolvedValue(undefined);
    const pausesRepo = {
      findOne: jest.fn().mockResolvedValue(null),
      save: jest.fn().mockResolvedValue(undefined),
    };
    const remove = jest.fn().mockResolvedValue({ affected: 1 });
    const find = jest.fn().mockResolvedValue([]);
    const update = jest.fn().mockResolvedValue({ affected: 1 });
    const managerSave = jest.fn((input: Partial<TimeEntry>) =>
      Promise.resolve({ id: 'entry-2', ...input } as TimeEntry),
    );
    const managerCreate = jest.fn(
      (_entity: unknown, input: Partial<TimeEntry>) => input,
    );
    const managerFindOne = jest.fn().mockResolvedValue(null);
    const manager = {
      update,
      save: managerSave,
      create: managerCreate,
      findOne: managerFindOne,
      find: find,
      delete: remove,
      getRepository: jest.fn().mockReturnValue(pausesRepo),
    } as unknown as EntityManager;
    const transaction = jest.fn(
      (fn: (manager: EntityManager) => Promise<unknown>) => fn(manager),
    );
    return {
      dataSource: { transaction } as unknown,
      transaction,
      save,
      remove,
      find,
      update,
      manager,
      managerSave,
      managerCreate,
      managerFindOne,
    };
  }

  function makeCaptureCleanup(pruned: Partial<PrunedCaptures> = {}) {
    const pruneUncovered = jest.fn().mockResolvedValue({
      appEvents: 0,
      urlSessions: 0,
      screenshots: 0,
      storageKeys: [],
      ...pruned,
    });
    const deleteStoredObjects = jest.fn().mockResolvedValue(undefined);
    return {
      captureCleanup: {
        pruneUncovered,
        deleteStoredObjects,
      } as unknown as CaptureCleanupService,
      pruneUncovered,
      deleteStoredObjects,
    };
  }

  function makeActivitySamplesRepo(rows: ActivitySample[] = []) {
    return {
      find: jest.fn().mockResolvedValue(rows),
    } as unknown as Repository<ActivitySample>;
  }

  function makeAuditLogService() {
    const record = jest.fn().mockResolvedValue(undefined);
    return {
      auditLogService: { record } as unknown as AuditLogService,
      record,
    };
  }

  /**
   * Only the day-boundary splitter reads it, for the Organisation's
   * timezone. Defaults to UTC so the split lands on a fixed instant whatever
   * timezone the test runner sits in — CI is UTC, this machine is not, and a
   * server-local expectation passes in one and fails in the other.
   */
  function makeOrganisationsRepo(
    timezone = 'UTC',
    timesheetModifyTime: 'off' | 'add_edit' = 'off',
    // Off unless a test is about it, so the rest needn't invent reasons.
    timesheetRequireReason = false,
    // On, since nearly every test starts an entry on a Project.
    projectsEnabled = true,
  ) {
    return {
      findOne: jest.fn().mockResolvedValue({
        settings: {
          timezone,
          timesheetModifyTime,
          timesheetRequireReason,
          projectsEnabled,
        },
      }),
      // The day-boundary splitter asks which timezones are in use.
      createQueryBuilder: jest.fn(() => ({
        select: jest.fn().mockReturnThis(),
        getRawMany: jest.fn().mockResolvedValue([{ zone: timezone }]),
      })),
    } as unknown as Repository<Organisation>;
  }

  type SplitQuery = {
    where: { startedAt?: { value: Date } };
    order?: Record<string, string>;
  };

  /** The splitter's own candidate queries — the abandoned-web-timer sweep
   * that runs first uses `find` too, unordered. */
  function splitQueries(find: jest.Mock): SplitQuery[] {
    return (find.mock.calls as [SplitQuery][])
      .map(([options]) => options)
      .filter((options) => options.order?.startedAt === 'ASC');
  }

  /** Each split query's cut-off instant, in order. */
  function splitCutOffs(find: jest.Mock): string[] {
    return splitQueries(find).map((options) =>
      options.where.startedAt!.value.toISOString(),
    );
  }

  /** Organisations spread over several timezones, for the splitter. */
  function makeZonesRepo(zones: string[]): Repository<Organisation> {
    return {
      createQueryBuilder: jest.fn(() => ({
        select: jest.fn().mockReturnThis(),
        getRawMany: jest
          .fn()
          .mockResolvedValue(zones.map((zone) => ({ zone }))),
      })),
    } as unknown as Repository<Organisation>;
  }

  function makeService(
    overrides: {
      timeEntriesRepo?: Repository<TimeEntry>;
      timeEntryPausesRepo?: Repository<TimeEntryPause>;
      membershipsRepo?: Repository<Membership>;
      organisationsRepo?: Repository<Organisation>;
      projectMembershipsRepo?: Repository<ProjectMembership>;
      projectTeamsRepo?: Repository<ProjectTeam>;
      projectsRepo?: Repository<Project>;
      tasksRepo?: Repository<Task>;
      activitySamplesRepo?: Repository<ActivitySample>;
      dataSource?: unknown;
      auditLogService?: AuditLogService;
      captureCleanup?: CaptureCleanupService;
    } = {},
  ) {
    return new TimeEntriesService(
      overrides.timeEntriesRepo ?? makeTimeEntriesRepo(),
      overrides.timeEntryPausesRepo ?? makeTimeEntryPausesRepo(),
      overrides.membershipsRepo ?? makeMembershipsRepo(),
      overrides.organisationsRepo ?? makeOrganisationsRepo(),
      overrides.projectMembershipsRepo ?? makeProjectMembershipsRepo(),
      overrides.projectTeamsRepo ?? makeProjectTeamsRepo(),
      overrides.projectsRepo ?? makeProjectsRepo(),
      overrides.tasksRepo ?? makeTasksRepo(),
      overrides.activitySamplesRepo ?? makeActivitySamplesRepo(),
      (overrides.dataSource ?? makeDataSource().dataSource) as never,
      overrides.auditLogService ?? makeAuditLogService().auditLogService,
      overrides.captureCleanup ?? makeCaptureCleanup().captureCleanup,
    );
  }

  const baseProject = {
    id: 'project-1',
    organisationId: 'org-1',
    archivedAt: null,
  } as Project;

  const baseTask = {
    id: 'task-1',
    projectId: 'project-1',
    closedAt: null,
  } as Task;

  const runningEntry = {
    id: 'entry-running',
    membershipId: 'm-1',
    projectId: 'project-1',
    taskId: null,
    startedAt: new Date('2026-01-01T09:00:00Z'),
    endedAt: null,
    source: TimeEntrySource.WEB,
    deviceId: null,
  } as TimeEntry;

  /** Answers `/current`'s two lookups: the cut entry, then "anything since?". */
  /** An Organisation whose only setting that matters is its idle policy. */
  function orgWithIdle(
    idleHandling: string,
    idleThresholdMinutes: number,
    timezone = 'UTC',
  ) {
    return {
      findOne: jest.fn().mockResolvedValue({
        settings: { timezone, idleHandling, idleThresholdMinutes },
      }),
    } as unknown as Repository<Organisation>;
  }

  function findCutThen(cut: TimeEntry, since: TimeEntry | null) {
    return jest.fn((options: FindOneOptions<TimeEntry>) => {
      const where = options.where as FindOptionsWhere<TimeEntry>;
      return Promise.resolve(where.closedAsAbandoned === true ? cut : since);
    });
  }

  describe('projects setting', () => {
    it('starts a timer with no project when projects are off', async () => {
      const create = jest.fn((value: object) => value);
      const service = makeService({
        timeEntriesRepo: makeTimeEntriesRepo({
          create,
          findOne: jest.fn().mockResolvedValue(null),
        }),
        organisationsRepo: makeOrganisationsRepo('UTC', 'off', false, false),
      });

      await service.start(
        'org-1',
        'user-1',
        null,
        undefined,
        TimeEntrySource.WEB,
        null,
      );

      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({ projectId: null, taskId: null }),
      );
    });

    it('refuses a project when projects are off', async () => {
      const service = makeService({
        organisationsRepo: makeOrganisationsRepo('UTC', 'off', false, false),
      });

      await expect(
        service.start(
          'org-1',
          'user-1',
          'project-1',
          undefined,
          TimeEntrySource.WEB,
          null,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('refuses a task when projects are off, since tasks belong to projects', async () => {
      const service = makeService({
        organisationsRepo: makeOrganisationsRepo('UTC', 'off', false, false),
      });

      await expect(
        service.start(
          'org-1',
          'user-1',
          null,
          'task-1',
          TimeEntrySource.WEB,
          null,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('requires a project when projects are on', async () => {
      const service = makeService();

      await expect(
        service.start(
          'org-1',
          'user-1',
          null,
          undefined,
          TimeEntrySource.WEB,
          null,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('treats an organisation that never set it as off', async () => {
      const service = makeService({
        organisationsRepo: {
          findOne: jest.fn().mockResolvedValue({ settings: {} }),
        } as unknown as Repository<Organisation>,
      });

      await expect(
        service.start(
          'org-1',
          'user-1',
          'project-1',
          undefined,
          TimeEntrySource.WEB,
          null,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('lets the web track alongside a device that also has no project', async () => {
      const service = makeService({
        timeEntriesRepo: makeTimeEntriesRepo({
          find: jest
            .fn()
            .mockResolvedValue([
              { ...runningEntry, deviceId: 'device-1', projectId: null },
            ]),
          create: jest.fn((value: object) => value),
        }),
        organisationsRepo: makeOrganisationsRepo('UTC', 'off', false, false),
      });

      await expect(
        service.start(
          'org-1',
          'user-1',
          null,
          undefined,
          TimeEntrySource.WEB,
          null,
        ),
      ).resolves.toBeDefined();
    });
  });

  describe('start', () => {
    it('keeps where the phone was when it started (ADR-0042)', async () => {
      const create = jest.fn((input: Partial<TimeEntry>) => input as TimeEntry);
      const service = makeService({
        timeEntriesRepo: makeTimeEntriesRepo({ create }),
      });

      await service.start(
        'org-1',
        'user-1',
        'project-1',
        undefined,
        TimeEntrySource.AGENT,
        'device-1',
        undefined,
        {
          location: {
            latitude: -18.9,
            longitude: 47.5,
            accuracyMeters: 12,
            jobSiteName: 'Office',
          },
        },
      );

      expect(create.mock.calls[0][0]).toMatchObject({
        startLatitude: -18.9,
        startLongitude: 47.5,
        startAccuracyMeters: 12,
        startJobSiteName: 'Office',
      });
      expect(create.mock.calls[0][0]).not.toHaveProperty('stopLatitude');
    });

    it('starts a timer and records an audit log entry', async () => {
      const { auditLogService, record } = makeAuditLogService();
      const service = makeService({ auditLogService });

      const result = await service.start(
        'org-1',
        'user-1',
        'project-1',
        undefined,
        TimeEntrySource.WEB,
        null,
      );

      expect(result.projectId).toBe('project-1');
      expect(result.endedAt).toBeNull();
      expect(record).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: 'time_entry.started' }),
      );
    });

    describe('kept idle time', () => {
      /** Returns the row handed to `create`, which is what gets persisted. */
      async function startWith(
        options: { idleSeconds?: number },
        requestedStartedAt?: Date,
        lastEndedAt?: Date,
      ) {
        const create = jest.fn(
          (input: Partial<TimeEntry>) => input as TimeEntry,
        );
        const service = makeService({
          timeEntriesRepo: makeTimeEntriesRepo({
            create,
            findOne: jest
              .fn()
              .mockResolvedValue(
                lastEndedAt ? ({ endedAt: lastEndedAt } as TimeEntry) : null,
              ),
          }),
        });
        await service.start(
          'org-1',
          'user-1',
          'project-1',
          undefined,
          TimeEntrySource.AGENT,
          'device-1',
          requestedStartedAt,
          options,
        );
        return create.mock.calls[0][0];
      }

      it('leaves a normal start with no idle time and no resumed type', async () => {
        const row = await startWith({});

        expect(row.idleSeconds).toBeNull();
        expect(row.type).toBeUndefined();
      });

      it('stores the kept stretch and marks the entry resumed', async () => {
        const startedAt = new Date(Date.now() - 20 * 60_000);
        const row = await startWith({ idleSeconds: 1200 }, startedAt);

        expect(row.idleSeconds).toBe(1200);
        expect(row.type).toBe(TimeEntryType.RESUMED);
      });

      // resolveStartedAt moves a start forward to the previous entry's end;
      // whatever it moved past is not inside this entry, so the idle stretch
      // loses the same amount off its front.
      it('takes clamped-away time off the front of the stretch', async () => {
        const requested = new Date(Date.now() - 20 * 60_000);
        const lastEndedAt = new Date(Date.now() - 15 * 60_000);
        const row = await startWith(
          { idleSeconds: 1200 },
          requested,
          lastEndedAt,
        );

        // 20 min reported, 5 min clamped away, 15 min actually inside.
        expect(row.idleSeconds).toBe(900);
      });

      // A wrong or hostile agent must not be able to call an entry more idle
      // than it is long.
      it('caps the stretch at the recorded span', async () => {
        const row = await startWith(
          { idleSeconds: 86_400 },
          new Date(Date.now() - 10 * 60_000),
        );

        expect(row.idleSeconds).toBeLessThanOrEqual(600);
        expect(row.idleSeconds).toBeGreaterThan(595);
      });

      // An entry starting now contains no past, so there is nothing for a
      // reported stretch to sit inside.
      it('ignores idle time reported against a start that was not backdated', async () => {
        const row = await startWith({ idleSeconds: 600 });

        expect(row.idleSeconds).toBeNull();
      });

      it('treats a stretch clamped away entirely as no idle time', async () => {
        const requested = new Date(Date.now() - 20 * 60_000);
        const lastEndedAt = new Date(Date.now());
        const row = await startWith(
          { idleSeconds: 600 },
          requested,
          lastEndedAt,
        );

        expect(row.idleSeconds).toBeNull();
        expect(row.type).toBeUndefined();
      });
    });

    it('starts at the time an offline device pressed start, never in the future', async () => {
      const create = jest.fn((value: object) => value);
      const timeEntriesRepo = makeTimeEntriesRepo({
        create,
        findOne: jest.fn().mockResolvedValue(null),
      });
      const service = makeService({ timeEntriesRepo });
      const past = new Date(Date.now() - 3_600_000);

      await service.start(
        'org-1',
        'user-1',
        'project-1',
        undefined,
        TimeEntrySource.AGENT,
        'device-1',
        past,
      );
      expect(create).toHaveBeenLastCalledWith(
        expect.objectContaining({ startedAt: past }),
      );

      await service.start(
        'org-1',
        'user-1',
        'project-1',
        undefined,
        TimeEntrySource.AGENT,
        'device-1',
        new Date(Date.now() + 3_600_000),
      );
      const used = create.mock.calls[1][0] as { startedAt: Date };
      expect(used.startedAt.getTime()).toBeLessThanOrEqual(Date.now());
    });

    /**
     * The web is account-level, so a timer running anywhere blocks a web
     * start — otherwise it becomes a second parallel timer of its own.
     */
    it('rejects a web start with a 409 when a timer is running on any device', async () => {
      const timeEntriesRepo = makeTimeEntriesRepo({
        find: jest.fn().mockResolvedValue([runningEntry]),
      });
      const service = makeService({ timeEntriesRepo });

      await expect(
        service.start(
          'org-1',
          'user-1',
          'project-1',
          undefined,
          TimeEntrySource.WEB,
          null,
        ),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    /**
     * A second Device joining the project already running is the case this
     * whole change exists for — it must not be refused.
     */
    it('allows a second device to start the same project', async () => {
      const timeEntriesRepo = makeTimeEntriesRepo({
        find: jest
          .fn()
          .mockResolvedValue([{ ...runningEntry, deviceId: 'device-a' }]),
      });
      const service = makeService({ timeEntriesRepo });

      await expect(
        service.start(
          'org-1',
          'user-1',
          runningEntry.projectId,
          undefined,
          TimeEntrySource.AGENT,
          'device-b',
        ),
      ).resolves.toBeDefined();
    });

    it('lets a second device start a different project', async () => {
      const timeEntriesRepo = makeTimeEntriesRepo({
        find: jest
          .fn()
          .mockResolvedValue([{ ...runningEntry, deviceId: 'device-a' }]),
      });
      const service = makeService({ timeEntriesRepo });

      await expect(
        service.start(
          'org-1',
          'user-1',
          'a-different-project',
          undefined,
          TimeEntrySource.AGENT,
          'device-b',
        ),
      ).resolves.toBeDefined();
    });

    it('lets the web join the project a device is already tracking', async () => {
      const service = makeService({
        timeEntriesRepo: makeTimeEntriesRepo({
          find: jest
            .fn()
            .mockResolvedValue([
              { ...runningEntry, projectId: 'project-1', deviceId: 'device-a' },
            ]),
        }),
      });

      await expect(
        service.start(
          'org-1',
          'user-1',
          'project-1',
          undefined,
          TimeEntrySource.WEB,
          null,
        ),
      ).resolves.toBeDefined();
    });

    it('refuses the web a different project from the one a device is tracking', async () => {
      const service = makeService({
        timeEntriesRepo: makeTimeEntriesRepo({
          find: jest
            .fn()
            .mockResolvedValue([
              { ...runningEntry, projectId: 'project-1', deviceId: 'device-a' },
            ]),
        }),
      });

      await expect(
        service.start(
          'org-1',
          'user-1',
          'a-different-project',
          undefined,
          TimeEntrySource.WEB,
          null,
        ),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('refuses a second web timer, so browsers share one between them', async () => {
      const service = makeService({
        timeEntriesRepo: makeTimeEntriesRepo({
          find: jest
            .fn()
            .mockResolvedValue([{ ...runningEntry, deviceId: null }]),
        }),
      });

      await expect(
        service.start(
          'org-1',
          'user-1',
          'project-1',
          undefined,
          TimeEntrySource.WEB,
          null,
        ),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('still refuses a second timer on the device already tracking', async () => {
      const timeEntriesRepo = makeTimeEntriesRepo({
        find: jest
          .fn()
          .mockResolvedValue([{ ...runningEntry, deviceId: 'device-a' }]),
      });
      const service = makeService({ timeEntriesRepo });

      await expect(
        service.start(
          'org-1',
          'user-1',
          'a-different-project',
          undefined,
          TimeEntrySource.AGENT,
          'device-a',
        ),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('rejects a caller with no active organisation membership', async () => {
      const membershipsRepo = makeMembershipsRepo({
        findOne: jest.fn().mockResolvedValue(null),
      });
      const service = makeService({ membershipsRepo });

      await expect(
        service.start(
          'org-1',
          'user-1',
          'project-1',
          undefined,
          TimeEntrySource.WEB,
          null,
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('allows an org admin/manager without a ProjectMembership', async () => {
      const membershipsRepo = makeMembershipsRepo({
        findOne: jest.fn().mockResolvedValue({
          id: 'm-admin',
          role: MembershipRole.ADMIN,
          timesheetModifyTime: 'add_edit',
        }),
      });
      const projectMembershipsRepo = makeProjectMembershipsRepo({
        findOne: jest.fn().mockResolvedValue(null),
      });
      const service = makeService({ membershipsRepo, projectMembershipsRepo });

      const result = await service.start(
        'org-1',
        'admin-1',
        'project-1',
        undefined,
        TimeEntrySource.WEB,
        null,
      );

      expect(result.projectId).toBe('project-1');
    });

    it('rejects a plain member with no ProjectMembership on this project', async () => {
      const projectMembershipsRepo = makeProjectMembershipsRepo({
        findOne: jest.fn().mockResolvedValue(null),
      });
      const service = makeService({ projectMembershipsRepo });

      await expect(
        service.start(
          'org-1',
          'user-1',
          'project-1',
          undefined,
          TimeEntrySource.WEB,
          null,
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('rejects a project viewer, who can see the project but not track time on it', async () => {
      const projectMembershipsRepo = makeProjectMembershipsRepo({
        findOne: jest.fn().mockResolvedValue({
          id: 'pm-1',
          role: ProjectMembershipRole.VIEWER,
        }),
      });
      const service = makeService({ projectMembershipsRepo });

      await expect(
        service.start(
          'org-1',
          'user-1',
          'project-1',
          undefined,
          TimeEntrySource.WEB,
          null,
        ),
      ).rejects.toThrow(
        'Project viewers can see this project but can’t log time on it.',
      );
    });

    it('rejects starting against an archived project', async () => {
      const projectsRepo = makeProjectsRepo({
        findOne: jest
          .fn()
          .mockResolvedValue({ ...baseProject, archivedAt: new Date() }),
      });
      const service = makeService({ projectsRepo });

      await expect(
        service.start(
          'org-1',
          'user-1',
          'project-1',
          undefined,
          TimeEntrySource.WEB,
          null,
        ),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('rejects starting against a closed task', async () => {
      const tasksRepo = makeTasksRepo({
        findOne: jest
          .fn()
          .mockResolvedValue({ ...baseTask, closedAt: new Date() }),
      });
      const service = makeService({ tasksRepo });

      await expect(
        service.start(
          'org-1',
          'user-1',
          'project-1',
          'task-1',
          TimeEntrySource.WEB,
          null,
        ),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('allows starting against an open task', async () => {
      const tasksRepo = makeTasksRepo({
        findOne: jest.fn().mockResolvedValue(baseTask),
      });
      const service = makeService({ tasksRepo });

      const result = await service.start(
        'org-1',
        'user-1',
        'project-1',
        'task-1',
        TimeEntrySource.WEB,
        null,
      );

      expect(result.taskId).toBe('task-1');
    });
  });

  describe('currentForAccount', () => {
    it("reports the web's own timer as its entry, not a device's", async () => {
      const timeEntriesRepo = makeTimeEntriesRepo({
        find: jest.fn().mockResolvedValue([
          { ...runningEntry, id: 'on-laptop', deviceId: 'device-a' },
          { ...runningEntry, id: 'on-web', deviceId: null },
        ]),
      });
      const service = makeService({ timeEntriesRepo });

      const current = await service.currentForAccount('org-1', 'user-1');

      expect(current.entry?.id).toBe('on-web');
      expect(current.elsewhere?.id).toBe('on-laptop');
    });

    it('reports neither when nothing is running, leaving the web free to start', async () => {
      const service = makeService({
        timeEntriesRepo: makeTimeEntriesRepo({
          find: jest.fn().mockResolvedValue([]),
        }),
      });

      const current = await service.currentForAccount('org-1', 'user-1');

      expect(current.entry).toBeNull();
      expect(current.elsewhere).toBeNull();
    });

    it("does not report the web's own timer as elsewhere", async () => {
      const service = makeService({
        timeEntriesRepo: makeTimeEntriesRepo({
          find: jest
            .fn()
            .mockResolvedValue([
              { ...runningEntry, id: 'on-web', deviceId: null },
            ]),
        }),
      });

      const current = await service.currentForAccount('org-1', 'user-1');

      expect(current.entry?.id).toBe('on-web');
      expect(current.elsewhere).toBeNull();
    });

    it('reports a device as elsewhere when the web has no timer of its own', async () => {
      const timeEntriesRepo = makeTimeEntriesRepo({
        find: jest
          .fn()
          .mockResolvedValue([
            { ...runningEntry, id: 'on-laptop', deviceId: 'device-a' },
          ]),
      });
      const service = makeService({ timeEntriesRepo });

      const current = await service.currentForAccount('org-1', 'user-1');

      expect(current.entry).toBeNull();
      expect(current.elsewhere?.id).toBe('on-laptop');
    });

    describe('heartbeat', () => {
      function pollWith(entry: Partial<TimeEntry>) {
        const update = jest.fn().mockResolvedValue({ affected: 1 });
        const service = makeService({
          timeEntriesRepo: makeTimeEntriesRepo({
            find: jest.fn().mockResolvedValue([{ ...runningEntry, ...entry }]),
            update,
          }),
        });
        return {
          update,
          poll: () => service.currentForAccount('org-1', 'user-1'),
        };
      }

      it("stamps the web's own timer when it has never been stamped", async () => {
        const { update, poll } = pollWith({
          id: 'on-web',
          deviceId: null,
          lastSeenAt: null,
        });

        await poll();

        expect(update).toHaveBeenCalledWith(
          { id: 'on-web', endedAt: expect.anything() as unknown },
          { lastSeenAt: expect.any(Date) as unknown },
        );
      });

      it('stamps again once the last stamp is a minute old', async () => {
        const { update, poll } = pollWith({
          id: 'on-web',
          deviceId: null,
          lastSeenAt: new Date(Date.now() - 61_000),
        });

        await poll();

        expect(update).toHaveBeenCalledTimes(1);
      });

      it('does not write on every 15s poll', async () => {
        const { update, poll } = pollWith({
          id: 'on-web',
          deviceId: null,
          lastSeenAt: new Date(Date.now() - 15_000),
        });

        await poll();

        expect(update).not.toHaveBeenCalled();
      });

      it("never stamps a device's timer: its heartbeat is the Device's", async () => {
        const { update, poll } = pollWith({
          id: 'on-laptop',
          deviceId: 'device-a',
          lastSeenAt: null,
        });

        await poll();

        expect(update).not.toHaveBeenCalled();
      });

      /**
       * The tab came back before the hourly cut ran. Stamping it would count
       * the quiet stretch nobody confirmed, so it is cut at its last poll
       * exactly as the cron would have cut it.
       */
      it('cuts at the last poll when a quiet tab polls again after the grace period', async () => {
        const lastSeenAt = new Date(Date.now() - 31 * 60_000);
        const entry = {
          ...runningEntry,
          id: 'on-web',
          deviceId: null,
          lastSeenAt,
        } as TimeEntry;
        const saved = { ...entry };
        const manager = {
          findOne: jest.fn().mockResolvedValue(saved),
          save: jest.fn((row: TimeEntry) =>
            Promise.resolve(Object.assign(saved, row)),
          ),
          getRepository: jest.fn(() => ({
            findOne: jest.fn().mockResolvedValue(null),
            save: jest.fn(),
          })),
        };
        const service = makeService({
          timeEntriesRepo: makeTimeEntriesRepo({
            find: jest
              .fn()
              .mockResolvedValueOnce([entry])
              .mockResolvedValue([]),
          }),
          dataSource: {
            transaction: jest.fn((cb: (m: unknown) => unknown) => cb(manager)),
          },
        });

        const current = await service.currentForAccount('org-1', 'user-1');

        expect(saved.endedAt).toEqual(lastSeenAt);
        expect(saved.closedAsAbandoned).toBe(true);
        expect(current.entry).toBeNull();
      });
    });

    describe('cutWhileAway', () => {
      const cutAt = new Date('2026-11-19T04:30:46.000Z');
      // The same day as the cut, in UTC (the test Organisation's zone).
      beforeEach(() => {
        jest.useFakeTimers({ now: new Date('2026-11-19T06:10:00.000Z') });
      });
      afterEach(() => {
        jest.useRealTimers();
      });

      const cutEntry = {
        ...runningEntry,
        id: 'on-web',
        organisationId: 'org-1',
        projectId: 'project-1',
        taskId: 'task-1',
        startedAt: new Date('2026-11-19T04:28:41.000Z'),
        endedAt: cutAt,
        lastSeenAt: cutAt,
        deviceId: null,
        closedAsAbandoned: true,
      } as TimeEntry;

      /**
       * Nothing is running and the latest web timer was cut while its tab
       * was quiet: the page is told, so the person can say whether they
       * were working instead of finding the time gone.
       */
      it('offers the cut timer back when nothing has started since', async () => {
        const service = makeService({
          timeEntriesRepo: makeTimeEntriesRepo({
            find: jest.fn().mockResolvedValue([]),
            findOne: findCutThen(cutEntry, null),
          }),
        });

        const current = await service.currentForAccount('org-1', 'user-1');

        expect(current.entry).toBeNull();
        expect(current.cutWhileAway).toEqual({
          entryId: 'on-web',
          startedAt: cutEntry.startedAt,
          endedAt: cutAt,
          projectId: 'project-1',
          taskId: 'task-1',
          returnedAt: new Date('2026-11-19T06:10:00.000Z'),
          canKeep: true,
        });
      });

      /**
       * Once the cut's day is over, Keep would count a night or a weekend
       * with one click, so the page is only told what happened.
       */
      it('no longer offers Keep once the day of the cut has ended', async () => {
        jest.setSystemTime(new Date('2026-11-20T00:05:00.000Z'));
        const service = makeService({
          timeEntriesRepo: makeTimeEntriesRepo({
            find: jest.fn().mockResolvedValue([]),
            findOne: findCutThen(cutEntry, null),
          }),
        });

        const current = await service.currentForAccount('org-1', 'user-1');

        expect(current.cutWhileAway?.entryId).toBe('on-web');
        expect(current.cutWhileAway?.canKeep).toBe(false);
      });

      /** The day is the Organisation's, not the server's. */
      it("counts the day in the Organisation's zone", async () => {
        // 21:30 UTC on the 19th is already the 20th in Antananarivo (UTC+3).
        jest.setSystemTime(new Date('2026-11-19T21:30:00.000Z'));
        const service = makeService({
          timeEntriesRepo: makeTimeEntriesRepo({
            find: jest.fn().mockResolvedValue([]),
            findOne: findCutThen(cutEntry, null),
          }),
          organisationsRepo: orgWithIdle('flag', 20, 'Indian/Antananarivo'),
        });

        const current = await service.currentForAccount('org-1', 'user-1');

        expect(current.cutWhileAway?.canKeep).toBe(false);
      });

      /**
       * ADR-0028: `auto_subtract` and `off` have nothing to ask, so the cut
       * stays, but the page still says what happened instead of stopping
       * silently.
       */
      it.each(['auto_subtract', 'off'])(
        'reports the cut without offering Keep when idle handling is %s',
        async (idleHandling) => {
          const service = makeService({
            timeEntriesRepo: makeTimeEntriesRepo({
              find: jest.fn().mockResolvedValue([]),
              findOne: findCutThen(cutEntry, null),
            }),
            organisationsRepo: orgWithIdle(idleHandling, 20),
          });

          const current = await service.currentForAccount('org-1', 'user-1');

          expect(current.cutWhileAway?.entryId).toBe('on-web');
          expect(current.cutWhileAway?.canKeep).toBe(false);
        },
      );

      describe('back within the idle threshold', () => {
        /** A cut 40 min ago, under a 60 min threshold. */
        function recentCut(): TimeEntry {
          // 40 min before the clock above: the same day.
          const endedAt = new Date('2026-11-19T05:30:00.000Z');
          return {
            ...cutEntry,
            startedAt: new Date(endedAt.getTime() - 60 * 60_000),
            endedAt,
            lastSeenAt: endedAt,
          };
        }

        /**
         * ADR-0028: back before the timeout picks up as if it never stopped.
         * The timer starts again from the cut, so nothing is lost, and no
         * question is shown.
         */
        it('reopens the cut timer, with no question', async () => {
          const cut = recentCut();
          const restarted = {
            ...runningEntry,
            id: 'on-web',
            deviceId: null,
          };
          const service = makeService({
            timeEntriesRepo: makeTimeEntriesRepo({
              find: jest
                .fn()
                .mockResolvedValueOnce([])
                .mockResolvedValue([restarted]),
              findOne: findCutThen(cut, null),
            }),
            organisationsRepo: orgWithIdle('flag', 60),
          });
          const reopen = jest
            .spyOn(service as never, 'reopenCutEntry')
            .mockResolvedValue({ id: 'on-web' } as never);

          const current = await service.currentForAccount('org-1', 'user-1');

          expect(reopen).toHaveBeenCalledWith(
            'org-1',
            'user-1',
            expect.objectContaining({
              entryId: 'on-web',
              endedAt: cut.endedAt,
            }),
          );
          expect(current.entry?.id).toBe('on-web');
          expect(current.cutWhileAway).toBeNull();
        });

        /** Past the threshold it's the person's call, as on the desktop. */
        it('asks instead once the threshold has passed', async () => {
          const service = makeService({
            timeEntriesRepo: makeTimeEntriesRepo({
              find: jest.fn().mockResolvedValue([]),
              findOne: findCutThen(recentCut(), null),
            }),
            organisationsRepo: orgWithIdle('flag', 20),
          });
          const reopen = jest.spyOn(service as never, 'reopenCutEntry');

          const current = await service.currentForAccount('org-1', 'user-1');

          expect(reopen).not.toHaveBeenCalled();
          expect(current.cutWhileAway?.entryId).toBe('on-web');
        });

        /** A refused restart (a work limit, say) leaves the question instead. */
        it('asks instead when the restart is refused', async () => {
          const service = makeService({
            timeEntriesRepo: makeTimeEntriesRepo({
              find: jest.fn().mockResolvedValue([]),
              findOne: findCutThen(recentCut(), null),
            }),
            organisationsRepo: orgWithIdle('flag', 60),
          });
          jest
            .spyOn(service as never, 'reopenCutEntry')
            .mockRejectedValue(
              new ForbiddenException('Daily limit reached.') as never,
            );

          const current = await service.currentForAccount('org-1', 'user-1');

          expect(current.entry).toBeNull();
          expect(current.cutWhileAway?.entryId).toBe('on-web');
        });
      });

      /**
       * A timer on another Device that started before the cut and ran on
       * through it already covers the time away, so it isn't offered either.
       * The lookup asks for anything still running or ended after the cut.
       */
      it('looks for anything running through the time away, not only started after it', async () => {
        const findOne = findCutThen(cutEntry, null);
        const service = makeService({
          timeEntriesRepo: makeTimeEntriesRepo({
            find: jest.fn().mockResolvedValue([]),
            findOne,
          }),
        });

        await service.currentForAccount('org-1', 'user-1');

        const overlapQuery = findOne.mock.calls
          .map(([options]) => options.where)
          .find(Array.isArray) as FindOptionsWhere<TimeEntry>[];
        expect(overlapQuery).toEqual([
          expect.objectContaining({
            organisationId: 'org-1',
            id: Not('on-web'),
            endedAt: IsNull(),
          }),
          expect.objectContaining({
            organisationId: 'org-1',
            id: Not('on-web'),
            endedAt: MoreThan(cutAt),
          }),
        ]);
      });

      it('does not offer it while a timer elsewhere runs through the time away', async () => {
        const onDesktop = {
          ...runningEntry,
          id: 'on-desktop',
          deviceId: 'device-1',
          startedAt: new Date('2026-11-19T04:00:00.000Z'),
          endedAt: null,
        } as TimeEntry;
        const service = makeService({
          timeEntriesRepo: makeTimeEntriesRepo({
            find: jest.fn().mockResolvedValue([]),
            findOne: findCutThen(cutEntry, onDesktop),
          }),
        });

        const current = await service.currentForAccount('org-1', 'user-1');

        expect(current.cutWhileAway).toBeNull();
      });

      /** Reopening it would overlap whatever came after, so it isn't offered. */
      it('does not offer it once anything has started after the cut', async () => {
        const later = {
          ...runningEntry,
          id: 'later',
          startedAt: new Date('2026-11-19T06:00:00.000Z'),
        };
        const service = makeService({
          timeEntriesRepo: makeTimeEntriesRepo({
            find: jest.fn().mockResolvedValue([]),
            findOne: findCutThen(cutEntry, later),
          }),
        });

        const current = await service.currentForAccount('org-1', 'user-1');

        expect(current.cutWhileAway).toBeNull();
      });
    });
  });

  describe('answerCutWhileAway', () => {
    const cutAt = new Date('2026-11-19T04:30:46.000Z');
    const returnedAt = new Date('2026-11-19T06:10:00.000Z');
    // Answered later the same day, in UTC (the test Organisation's zone).
    beforeEach(() => {
      jest.useFakeTimers({ now: new Date('2026-11-19T06:20:00.000Z') });
    });
    afterEach(() => {
      jest.useRealTimers();
    });

    /** Past the cut's day, Keep and Discard aren't offered, so neither is taken. */
    it.each(['keep', 'discard'] as const)(
      'refuses %s once the day of the cut has ended',
      async (answer) => {
        jest.setSystemTime(new Date('2026-11-20T08:00:00.000Z'));
        const { service, start } = serviceOffering();

        await expect(
          service.answerCutWhileAway('org-1', 'user-1', 'on-web', answer),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(start).not.toHaveBeenCalled();
      },
    );

    function cutEntry(): TimeEntry {
      return {
        ...runningEntry,
        id: 'on-web',
        organisationId: 'org-1',
        membershipId: 'm-1',
        projectId: 'project-1',
        taskId: 'task-1',
        startedAt: new Date('2026-11-19T04:28:41.000Z'),
        endedAt: cutAt,
        lastSeenAt: cutAt,
        deviceId: null,
        closedAsAbandoned: true,
      };
    }

    /** `/current` offers this cut: the same two lookups it makes. */
    function serviceOffering(since: TimeEntry | null = null) {
      const service = makeService({
        timeEntriesRepo: makeTimeEntriesRepo({
          findOne: findCutThen(cutEntry(), since),
        }),
      });
      const start = jest
        .spyOn(service, 'start')
        .mockResolvedValue({ id: 'new-entry' } as TimeEntrySummary);
      const reopen = jest
        .spyOn(service as never, 'reopenCutEntry')
        .mockResolvedValue({ id: 'on-web' } as never);
      return { service, start, reopen };
    }

    /** ADR-0028 Keep: the cut entry carries on, so the time away counts. */
    it('keeps the time away by reopening the cut entry', async () => {
      const { service, start, reopen } = serviceOffering();

      const result = await service.answerCutWhileAway(
        'org-1',
        'user-1',
        'on-web',
        'keep',
      );

      expect(reopen).toHaveBeenCalledWith(
        'org-1',
        'user-1',
        expect.objectContaining({ entryId: 'on-web', endedAt: cutAt }),
      );
      expect(start).not.toHaveBeenCalled();
      expect(result?.id).toBe('on-web');
    });

    /** The ticket's Discard: the time away is dropped, and a new timer starts now. */
    it('discards the time away by starting a new timer from now', async () => {
      const { service, start } = serviceOffering();

      await service.answerCutWhileAway('org-1', 'user-1', 'on-web', 'discard');

      expect(start).toHaveBeenCalledWith(
        'org-1',
        'user-1',
        'project-1',
        'task-1',
        TimeEntrySource.WEB,
        null,
      );
    });

    /** Under `auto_subtract` Keep isn't offered, so it can't be taken. */
    it('refuses an answer when idle handling is not flag', async () => {
      const service = makeService({
        timeEntriesRepo: makeTimeEntriesRepo({
          findOne: findCutThen(cutEntry(), null),
        }),
        organisationsRepo: orgWithIdle('auto_subtract', 20),
      });
      const start = jest.spyOn(service, 'start');
      const reopen = jest.spyOn(service as never, 'reopenCutEntry');

      await expect(
        service.answerCutWhileAway('org-1', 'user-1', 'on-web', 'keep'),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(start).not.toHaveBeenCalled();
      expect(reopen).not.toHaveBeenCalled();
    });

    /** Only the cut `/current` offered this person, so never a colleague's. */
    it('refuses an entry it did not offer', async () => {
      const { service, start } = serviceOffering();

      await expect(
        service.answerCutWhileAway('org-1', 'user-1', 'not-offered', 'keep'),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(start).not.toHaveBeenCalled();
    });

    /** A timer started since settled it, and so did a second tab's answer. */
    it('refuses once anything has started after the cut', async () => {
      const { service, start } = serviceOffering({
        ...runningEntry,
        id: 'later',
        startedAt: returnedAt,
      });

      await expect(
        service.answerCutWhileAway('org-1', 'user-1', 'on-web', 'keep'),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(start).not.toHaveBeenCalled();
    });

    /** ADR-0028: a refused restart keeps the question open. */
    it('passes a refused reopen back, and keeps the question', async () => {
      const { service, reopen } = serviceOffering();
      reopen.mockRejectedValue(
        new ForbiddenException('Daily limit reached.') as never,
      );

      await expect(
        service.answerCutWhileAway('org-1', 'user-1', 'on-web', 'keep'),
      ).rejects.toBeInstanceOf(ForbiddenException);
      // Nothing was written, so /current still offers the same cut.
    });

    describe('Keep, end to end', () => {
      /** The service with only the transaction's re-read mocked. */
      function keepSetup(running: TimeEntry[] = []) {
        const data = makeDataSource();
        data.managerFindOne.mockResolvedValue(cutEntry());
        const audit = makeAuditLogService();
        const service = makeService({
          timeEntriesRepo: makeTimeEntriesRepo({
            find: jest.fn().mockResolvedValue(running),
            findOne: findCutThen(cutEntry(), null),
          }),
          tasksRepo: makeTasksRepo({
            findOne: jest.fn().mockResolvedValue(baseTask),
          }),
          dataSource: data.dataSource,
          auditLogService: audit.auditLogService,
        });
        return { service, data, audit };
      }

      /**
       * The ticket's Keep: the entry carries on from where it was cut and
       * is running again, as if it never stopped. The time away was only
       * confirmed by the person, so it's tagged for an admin.
       */
      it('reopens the same entry and tags the time away', async () => {
        const { service, data, audit } = keepSetup();

        await service.answerCutWhileAway('org-1', 'user-1', 'on-web', 'keep');

        const saved = data.managerSave.mock.calls[0][0] as TimeEntry;
        expect(saved).toMatchObject({
          id: 'on-web',
          startedAt: new Date('2026-11-19T04:28:41.000Z'),
          endedAt: null,
          closedAsAbandoned: false,
          lastSeenAt: new Date('2026-11-19T06:20:00.000Z'),
          // 04:30:46 to 06:20:00.
          reportedLateSeconds: 6554,
        });
        const [, row] = audit.record.mock.calls[0] as [
          unknown,
          { action: string; metadata: Record<string, unknown> },
        ];
        expect(row.action).toBe('time_entry.kept_after_browser_offline');
        expect(row.metadata).toMatchObject({
          timeEntryId: 'on-web',
          keptSeconds: 6554,
        });
      });

      /** Another tab got there first: nothing is reopened twice. */
      it('refuses while a web timer is already running', async () => {
        const { service, data } = keepSetup([
          { ...runningEntry, id: 'other-tab', deviceId: null },
        ]);

        await expect(
          service.answerCutWhileAway('org-1', 'user-1', 'on-web', 'keep'),
        ).rejects.toBeInstanceOf(ConflictException);
        expect(data.managerSave).not.toHaveBeenCalled();
      });

      /** Answered already, between `/current` and this answer. */
      it('refuses when the entry is no longer the cut one', async () => {
        const { service, data } = keepSetup();
        data.managerFindOne.mockResolvedValue({
          ...cutEntry(),
          endedAt: null,
          closedAsAbandoned: false,
        });

        await expect(
          service.answerCutWhileAway('org-1', 'user-1', 'on-web', 'keep'),
        ).rejects.toBeInstanceOf(NotFoundException);
        expect(data.managerSave).not.toHaveBeenCalled();
      });
    });
  });

  describe('stop', () => {
    // "Why did my timer stop?" used to need the person asked. The Device
    // now says why it ended an entry, and the timesheet shows it.
    it('records why the Device ended the entry', async () => {
      const save = jest.fn((entry: TimeEntry) => Promise.resolve(entry));
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: jest.fn().mockResolvedValue({ ...runningEntry }),
        save,
      });
      const service = makeService({ timeEntriesRepo });

      await service.stop('org-1', 'user-1', 'device-1', undefined, {
        stopReason: 'idle',
      });

      expect(save).toHaveBeenCalledWith(
        expect.objectContaining({ stopReason: 'idle' }),
      );
    });

    it('records an update restart Hi Day ended after the hour', async () => {
      const save = jest.fn((entry: TimeEntry) => Promise.resolve(entry));
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: jest.fn().mockResolvedValue({ ...runningEntry }),
        save,
      });
      const service = makeService({ timeEntriesRepo });

      await service.stop('org-1', 'user-1', 'device-1', undefined, {
        stopReason: 'app_update',
      });

      expect(save).toHaveBeenCalledWith(
        expect.objectContaining({ stopReason: 'app_update' }),
      );
    });

    it('records no reason when the person stopped it', async () => {
      const save = jest.fn((entry: TimeEntry) => Promise.resolve(entry));
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: jest.fn().mockResolvedValue({ ...runningEntry }),
        save,
      });
      const service = makeService({ timeEntriesRepo });

      await service.stop('org-1', 'user-1', 'device-1');

      expect(save).toHaveBeenCalledWith(
        expect.objectContaining({ stopReason: null }),
      );
    });

    it('stops all the same on a reason it does not know, keeping none', async () => {
      const save = jest.fn((entry: TimeEntry) => Promise.resolve(entry));
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: jest.fn().mockResolvedValue({ ...runningEntry }),
        save,
      });
      const service = makeService({ timeEntriesRepo });

      const result = await service.stop(
        'org-1',
        'user-1',
        'device-1',
        undefined,
        {
          stopReason: 'something-newer',
        },
      );

      expect(result.endedAt).not.toBeNull();
      expect(save).toHaveBeenCalledWith(
        expect.objectContaining({ stopReason: null }),
      );
    });

    it('keeps where the phone was when it stopped (ADR-0042)', async () => {
      const save = jest.fn((entry: TimeEntry) => Promise.resolve(entry));
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: jest.fn().mockResolvedValue({ ...runningEntry }),
        save,
      });
      const service = makeService({ timeEntriesRepo });

      await service.stop('org-1', 'user-1', null, undefined, {
        location: {
          latitude: -18.9,
          longitude: 47.5,
          accuracyMeters: 12,
          jobSiteName: 'Office',
        },
      });

      expect(save).toHaveBeenCalledWith(
        expect.objectContaining({
          stopLatitude: -18.9,
          stopJobSiteName: 'Office',
        }),
      );
    });

    it('stops the running timer and records an audit log entry', async () => {
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: jest.fn().mockResolvedValue({ ...runningEntry }),
      });
      const { auditLogService, record } = makeAuditLogService();
      const service = makeService({ timeEntriesRepo, auditLogService });

      const result = await service.stop('org-1', 'user-1', null);

      expect(result.endedAt).not.toBeNull();
      expect(record).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: 'time_entry.stopped' }),
      );
    });

    it('throws when no timer is running', async () => {
      const service = makeService();

      await expect(
        service.stop('org-1', 'user-1', null),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('backdates the stop when given an explicit endedAt, and records by how much — not that anything was discarded', async () => {
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: jest.fn().mockResolvedValue({ ...runningEntry }),
      });
      const { auditLogService, record } = makeAuditLogService();
      const service = makeService({ timeEntriesRepo, auditLogService });
      const backdatedEndedAt = new Date(Date.now() - 60_000);

      const result = await service.stop(
        'org-1',
        'user-1',
        null,
        backdatedEndedAt,
      );

      expect(result.endedAt).toEqual(backdatedEndedAt);
      expect(record).toHaveBeenCalledTimes(1);
      const call = record.mock.calls[0] as [
        unknown,
        { metadata: Record<string, unknown> },
      ];
      // The desktop also backdates a stop while it waits to hear whether
      // idle time is kept, so "discarded" would often be false (ADR-0028).
      expect(call[1].metadata).not.toHaveProperty('discardedSeconds');
      expect(call[1].metadata.backdatedSeconds).toBeGreaterThanOrEqual(59);
    });

    it('rejects a backdated stop at or before the entry started', async () => {
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: jest.fn().mockResolvedValue({ ...runningEntry }),
      });
      const service = makeService({ timeEntriesRepo });

      await expect(
        service.stop('org-1', 'user-1', null, new Date('2025-12-31T00:00:00Z')),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('rejects a stop from the web dated in the future', async () => {
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: jest.fn().mockResolvedValue({ ...runningEntry }),
      });
      const service = makeService({ timeEntriesRepo });

      await expect(
        service.stop('org-1', 'user-1', null, new Date(Date.now() + 60_000)),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    // A Device's clock running ahead of ours: refusing its stop left the
    // entry open and capture running after the person had stopped.
    it("ends a Device's stop dated in the future now instead of refusing it", async () => {
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: jest.fn().mockResolvedValue({
          ...runningEntry,
          deviceId: 'device-1',
          startedAt: new Date(Date.now() - 60 * 60 * 1000),
        }),
      });
      const { auditLogService, record } = makeAuditLogService();
      const service = makeService({ timeEntriesRepo, auditLogService });
      const before = Date.now();

      const result = await service.stop(
        'org-1',
        'user-1',
        'device-1',
        new Date(Date.now() + 5 * 60_000),
      );

      const endedAt = (result.endedAt as Date).getTime();
      expect(endedAt).toBeGreaterThanOrEqual(before);
      expect(endedAt).toBeLessThanOrEqual(Date.now());
      const call = record.mock.calls[0] as [
        unknown,
        { metadata: Record<string, unknown> },
      ];
      expect(call[1].metadata.clockAheadSeconds).toBeGreaterThanOrEqual(299);
      expect(call[1].metadata).not.toHaveProperty('backdatedSeconds');
    });

    // Replaying an offline start then its stop, both stamped ahead: the
    // start is pulled back to now, and the stop can land the same instant.
    it("never refuses a Device's future stop, even on an entry that began this instant", async () => {
      const startedAt = new Date(Date.now() + 1_000);
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: jest.fn().mockResolvedValue({
          ...runningEntry,
          deviceId: 'device-1',
          startedAt,
        }),
      });
      const service = makeService({ timeEntriesRepo });

      const result = await service.stop(
        'org-1',
        'user-1',
        'device-1',
        new Date(Date.now() + 5 * 60_000),
      );

      expect((result.endedAt as Date).getTime()).toBe(startedAt.getTime() + 1);
    });

    // An idle stop is dated where input stopped, which for a timer the
    // agent started by itself can be before the entry began; and a start
    // the server moved forward can pass a stop already queued. Refusing
    // either left the person told their time "could not be saved".
    it("ends a Device's stop dated before its entry started at the start instead of refusing it", async () => {
      const startedAt = new Date(Date.now() - 10 * 60_000);
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: jest.fn().mockResolvedValue({
          ...runningEntry,
          deviceId: 'device-1',
          startedAt,
        }),
      });
      const { auditLogService, record } = makeAuditLogService();
      const service = makeService({ timeEntriesRepo, auditLogService });

      const result = await service.stop(
        'org-1',
        'user-1',
        'device-1',
        new Date(startedAt.getTime() - 20 * 60_000),
        { entryId: runningEntry.id },
      );

      expect((result.endedAt as Date).getTime()).toBe(startedAt.getTime() + 1);
      const call = record.mock.calls[0] as [
        unknown,
        { metadata: Record<string, unknown> },
      ];
      expect(call[1].metadata.beforeStartSeconds).toBe(1200);
    });

    it("ends a Device's stop dated exactly at its start at the start instead of refusing it", async () => {
      const startedAt = new Date(Date.now() - 10 * 60_000);
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: jest.fn().mockResolvedValue({
          ...runningEntry,
          deviceId: 'device-1',
          startedAt,
        }),
      });
      const service = makeService({ timeEntriesRepo });

      const result = await service.stop(
        'org-1',
        'user-1',
        'device-1',
        new Date(startedAt.getTime()),
        { entryId: runningEntry.id },
      );

      expect((result.endedAt as Date).getTime()).toBe(startedAt.getTime() + 1);
    });

    // An agent from before stops named their entry: its stop may be a stale
    // one whose start was lost, and ending what runs now would stop a timer
    // somebody is using.
    it("still refuses a Device's stop dated before the start when it names no entry", async () => {
      const startedAt = new Date(Date.now() - 10 * 60_000);
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: jest.fn().mockResolvedValue({
          ...runningEntry,
          deviceId: 'device-1',
          startedAt,
        }),
      });
      const service = makeService({ timeEntriesRepo });

      await expect(
        service.stop(
          'org-1',
          'user-1',
          'device-1',
          new Date(startedAt.getTime() - 20 * 60_000),
        ),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it("keeps a Device's stop dated in the past where it was", async () => {
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: jest.fn().mockResolvedValue({
          ...runningEntry,
          deviceId: 'device-1',
          startedAt: new Date(Date.now() - 60 * 60 * 1000),
        }),
      });
      const service = makeService({ timeEntriesRepo });
      const backdated = new Date(Date.now() - 10 * 60_000);

      const result = await service.stop(
        'org-1',
        'user-1',
        'device-1',
        backdated,
      );

      expect(result.endedAt).toEqual(backdated);
    });
  });

  /**
   * What an agent that was offline hands back on reconnect, and the two
   * ways that used to go wrong: hours written twice because a response
   * was lost, and hours truncated because the sweeper had already given
   * up on the device. See docs/adr/0025-...
   */
  describe('offline reconciliation', () => {
    const DAY_MS = 24 * 60 * 60 * 1000;

    /**
     * An entry the sweeper closed `agoMs` ago, on this device. Relative to
     * now on purpose: every rule it exercises — the backdating limit, "only
     * forwards" — is measured against the current clock, so a fixed
     * calendar date would drift out of range and pass for the wrong reason.
     */
    function sweptEntry(agoMs: number): TimeEntry {
      const endedAt = new Date(Date.now() - agoMs);
      return {
        ...runningEntry,
        id: 'entry-swept',
        source: TimeEntrySource.AGENT,
        deviceId: 'device-1',
        startedAt: new Date(endedAt.getTime() - 60 * 60 * 1000),
        endedAt,
        closedAsAbandoned: true,
      };
    }

    /** The sweeper gave up four hours ago; the person worked on regardless. */
    const SWEPT_AGO_MS = 4 * 60 * 60 * 1000;

    /**
     * `stop` asks three separate questions of this repository — is anything
     * running on this device, is there an entry the sweeper closed, and did
     * the device start anything after that one — so route on the query
     * rather than on call order, which silently answered the wrong one.
     */
    function sweptRepoFindOne(
      swept: TimeEntry | null,
      next: TimeEntry | null = null,
    ) {
      return jest
        .fn()
        .mockImplementation((options?: { where?: Record<string, unknown> }) => {
          const where = options?.where ?? {};
          if ('closedAsAbandoned' in where) return Promise.resolve(swept);
          if ('startedAt' in where) {
            if (!next) return Promise.resolve(null);
            // Two questions reach here: the overlap check asks for anything
            // started after, the chain walk for an exact boundary.
            const operator = where.startedAt as {
              type?: string;
              value?: Date;
            };
            if (operator?.type === 'equal') {
              return Promise.resolve(
                next.startedAt.getTime() === operator.value?.getTime()
                  ? next
                  : null,
              );
            }
            return Promise.resolve(next);
          }
          return Promise.resolve(null);
        });
    }

    /**
     * A stop pressed at 21:41 offline and replayed at 04:30, by which time
     * the server had carried the evening's entry across midnight itself.
     * Every replay met a row it was never about and was deleted as hours
     * that could not be saved.
     */
    describe('a night the server guessed its way through', () => {
      const EVENING = new Date('2026-11-09T18:05:00.000Z');
      const MIDNIGHT = new Date('2026-11-10T00:00:00.000Z');
      const REALLY_STOPPED = new Date('2026-11-09T21:41:00.000Z');

      // "Now" is the morning after that night. Left to the real clock, the
      // night fell past the server's 30-day backdating limit a month on,
      // and these failed for a reason that has nothing to do with them.
      // Only Date is faked; timers stay real.
      beforeEach(() => {
        jest.useFakeTimers({
          now: new Date('2026-11-10T08:00:00.000Z'),
          doNotFake: [
            'nextTick',
            'setImmediate',
            'clearImmediate',
            'setTimeout',
            'clearTimeout',
            'setInterval',
            'clearInterval',
            'queueMicrotask',
          ],
        });
      });
      afterEach(() => jest.useRealTimers());

      /** What the day-boundary split leaves behind: a closed half and an open one. */
      function splitOvernight() {
        const evening = {
          ...runningEntry,
          id: 'entry-evening',
          source: TimeEntrySource.AGENT,
          deviceId: 'device-1',
          startedAt: EVENING,
          endedAt: MIDNIGHT,
          closedAsAbandoned: true,
        } as TimeEntry;
        const invented = {
          ...runningEntry,
          id: 'entry-invented',
          source: TimeEntrySource.AGENT,
          deviceId: 'device-1',
          startedAt: MIDNIGHT,
          endedAt: null,
        } as TimeEntry;
        return { evening, invented };
      }

      function repoFor(evening: TimeEntry, invented: TimeEntry | null) {
        return jest
          .fn()
          .mockImplementation(
            (options?: { where?: Record<string, unknown> }) => {
              const where = options?.where ?? {};
              if ('id' in where) return Promise.resolve(evening);
              if ('startedAt' in where) {
                const operator = where.startedAt as { value?: Date };
                return Promise.resolve(
                  invented &&
                    invented.startedAt.getTime() === operator?.value?.getTime()
                    ? invented
                    : null,
                );
              }
              return Promise.resolve(null);
            },
          );
      }

      it('ends the entry the device names, not the one the split left running', async () => {
        const { evening, invented } = splitOvernight();
        const save = jest.fn((input: Partial<TimeEntry>) =>
          Promise.resolve(input as TimeEntry),
        );
        const service = makeService({
          timeEntriesRepo: makeTimeEntriesRepo({
            findOne: repoFor(evening, invented),
            save,
          }),
        });

        const result = await service.stop(
          'org-1',
          'user-1',
          'device-1',
          REALLY_STOPPED,
          { entryId: 'entry-evening' },
        );

        expect(result.id).toBe('entry-evening');
        expect(result.endedAt).toEqual(REALLY_STOPPED);
        // No longer a guess, so nothing may reopen it a second time.
        expect(save).toHaveBeenCalledWith(
          expect.objectContaining({ closedAsAbandoned: false }),
        );
      });

      it('removes the span the split invented past that stop', async () => {
        const { evening, invented } = splitOvernight();
        const { dataSource, remove } = makeDataSource();
        const service = makeService({
          dataSource,
          timeEntriesRepo: makeTimeEntriesRepo({
            findOne: repoFor(evening, invented),
          }),
        });

        await service.stop('org-1', 'user-1', 'device-1', REALLY_STOPPED, {
          entryId: 'entry-evening',
        });

        // Left behind, it is still open — and the morning's start would meet
        // "a timer is already running on this device".
        expect(remove).toHaveBeenCalledWith(TimeEntry, {
          id: 'entry-invented',
        });
      });

      /**
       * Working *through* the boundary. Ending the first row instead left it
       * overlapping a successor still open, and the morning's start met
       * that successor with a 409.
       */
      it('ends the row holding the stop when the work ran past the boundary', async () => {
        const { evening, invented } = splitOvernight();
        const workedOn = new Date(MIDNIGHT.getTime() + 8 * 60 * 60 * 1000);
        const { dataSource, remove } = makeDataSource();
        const service = makeService({
          dataSource,
          timeEntriesRepo: makeTimeEntriesRepo({
            findOne: repoFor(evening, invented),
            save: jest.fn((input: Partial<TimeEntry>) =>
              Promise.resolve(input as TimeEntry),
            ),
          }),
        });

        const result = await service.stop(
          'org-1',
          'user-1',
          'device-1',
          workedOn,
          { entryId: 'entry-evening' },
        );

        expect(result.id).toBe('entry-invented');
        expect(result.endedAt).toEqual(workedOn);
        // The evening's own half is a true split, not something to undo.
        expect(remove).not.toHaveBeenCalled();
      });

      it('leaves an entry somebody really stopped where the split put it', async () => {
        const { evening, invented } = splitOvernight();
        const stopped = { ...invented, endedAt: MIDNIGHT } as TimeEntry;
        const { dataSource, remove } = makeDataSource();
        const service = makeService({
          dataSource,
          timeEntriesRepo: makeTimeEntriesRepo({
            findOne: repoFor(evening, stopped),
          }),
        });

        await service.stop('org-1', 'user-1', 'device-1', REALLY_STOPPED, {
          entryId: 'entry-evening',
        });

        expect(remove).not.toHaveBeenCalled();
      });

      it('answers a stop that has already happened rather than refusing it', async () => {
        const settled = {
          ...runningEntry,
          id: 'entry-evening',
          deviceId: 'device-1',
          startedAt: EVENING,
          endedAt: REALLY_STOPPED,
          closedAsAbandoned: false,
        } as TimeEntry;
        const save = jest.fn();
        const service = makeService({
          timeEntriesRepo: makeTimeEntriesRepo({
            findOne: jest.fn().mockResolvedValue(settled),
            save,
          }),
        });

        const result = await service.stop(
          'org-1',
          'user-1',
          'device-1',
          REALLY_STOPPED,
          { entryId: 'entry-evening' },
        );

        expect(result.endedAt).toEqual(REALLY_STOPPED);
        expect(save).not.toHaveBeenCalled();
      });
    });

    describe('the clock a device is handed', () => {
      it('counts only today, however long the entry has been open', async () => {
        const now = Date.now();
        const todayStart = new Date(
          Date.UTC(
            new Date(now).getUTCFullYear(),
            new Date(now).getUTCMonth(),
            new Date(now).getUTCDate(),
          ),
        );
        // Open since four hours before midnight and never closed — the
        // twenty-hour day somebody woke up to.
        const open = {
          ...runningEntry,
          id: 'entry-overnight',
          deviceId: 'device-1',
          startedAt: new Date(todayStart.getTime() - 4 * 60 * 60 * 1000),
          endedAt: null,
        } as TimeEntry;
        const service = makeService({
          timeEntriesRepo: makeTimeEntriesRepo({
            findOne: jest.fn().mockResolvedValue(open),
            find: jest.fn().mockResolvedValue([open]),
          }),
        });

        const result = await service.current('org-1', 'user-1', 'device-1');

        const sinceMidnight = Math.floor((now - todayStart.getTime()) / 1000);
        expect(result.workedSeconds).toBeLessThanOrEqual(sinceMidnight + 2);
        expect(result.workedSeconds).toBeGreaterThanOrEqual(sinceMidnight - 2);
      });
    });

    describe('replayed operations', () => {
      it('returns the entry a replayed start already created, rather than a conflict', async () => {
        const existing = {
          ...runningEntry,
          id: 'entry-already-started',
          startOperationId: 'op-1',
        } as TimeEntry;
        const findOne = jest.fn().mockResolvedValue(existing);
        const save = jest.fn((input: Partial<TimeEntry>) =>
          Promise.resolve({ id: 'entry-1', ...input } as TimeEntry),
        );
        const service = makeService({
          timeEntriesRepo: makeTimeEntriesRepo({ findOne, save }),
        });

        const result = await service.start(
          'org-1',
          'user-1',
          'project-1',
          undefined,
          TimeEntrySource.AGENT,
          'device-1',
          undefined,
          { operationId: 'op-1' },
        );

        expect(result.id).toBe('entry-already-started');
        // The point of the check: without it this is the 409 that names
        // the very entry the first attempt created.
        expect(save).not.toHaveBeenCalled();
      });

      it('returns the entry a replayed stop already ended, rather than a 404', async () => {
        const existing = {
          ...runningEntry,
          id: 'entry-already-stopped',
          endedAt: new Date('2026-01-01T10:00:00Z'),
          stopOperationId: 'op-2',
        } as TimeEntry;
        const save = jest.fn((input: Partial<TimeEntry>) =>
          Promise.resolve({ id: 'entry-1', ...input } as TimeEntry),
        );
        const service = makeService({
          timeEntriesRepo: makeTimeEntriesRepo({
            findOne: jest.fn().mockResolvedValue(existing),
            save,
          }),
        });

        const result = await service.stop(
          'org-1',
          'user-1',
          'device-1',
          undefined,
          { operationId: 'op-2' },
        );

        expect(result.id).toBe('entry-already-stopped');
        expect(save).not.toHaveBeenCalled();
      });

      it('records the operation ids it was given, so a later replay can find them', async () => {
        const create = jest.fn(
          (input: Partial<TimeEntry>) => input as TimeEntry,
        );
        const service = makeService({
          timeEntriesRepo: makeTimeEntriesRepo({ create }),
        });

        await service.start(
          'org-1',
          'user-1',
          'project-1',
          undefined,
          TimeEntrySource.AGENT,
          'device-1',
          undefined,
          { operationId: 'op-3' },
        );

        expect(create).toHaveBeenCalledWith(
          expect.objectContaining({ startOperationId: 'op-3' }),
        );
      });

      it('treats a unique violation on the operation id as the replay it is', async () => {
        const winner = {
          ...runningEntry,
          id: 'entry-winner',
          startOperationId: 'op-4',
        } as TimeEntry;
        // Nothing found on the way in (so the start proceeds), the row
        // found on the way out — the race this exists for.
        const findOne = jest
          .fn()
          .mockResolvedValueOnce(null)
          .mockResolvedValue(winner);
        const save = jest.fn().mockRejectedValue(
          Object.assign(new Error('duplicate key'), {
            driverError: { code: '23505' },
          }),
        );
        const timeEntriesRepo = makeTimeEntriesRepo({ findOne, save });
        const service = makeService({ timeEntriesRepo });

        const result = await service.start(
          'org-1',
          'user-1',
          'project-1',
          undefined,
          TimeEntrySource.AGENT,
          'device-1',
          undefined,
          { operationId: 'op-4' },
        );

        expect(result.id).toBe('entry-winner');
      });
    });

    describe('a switch writes two rows, and replays like both', () => {
      it('records an id on each row it writes', async () => {
        const running = { ...runningEntry, deviceId: 'device-1' } as TimeEntry;
        // Both rows are written inside the transaction, so the assertions
        // belong on its manager rather than on the repository.
        const { dataSource, managerSave, managerCreate, managerFindOne } =
          makeDataSource();
        managerFindOne.mockResolvedValue(running);
        const service = makeService({
          dataSource,
          timeEntriesRepo: makeTimeEntriesRepo({
            findOne: jest.fn().mockResolvedValue(null),
          }),
        });

        await service.switchTo(
          'org-1',
          'user-1',
          'project-1',
          undefined,
          TimeEntrySource.AGENT,
          'device-1',
          { stopOperationId: 'op-stop', startOperationId: 'op-start' },
        );

        // The queued stop and start replay under these very ids.
        expect(managerSave).toHaveBeenCalledWith(
          expect.objectContaining({ stopOperationId: 'op-stop' }),
        );
        expect(managerCreate).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ startOperationId: 'op-start' }),
        );
      });

      it('returns what a replayed switch already started, rather than starting a second', async () => {
        const existing = {
          ...runningEntry,
          id: 'entry-already-switched',
          startOperationId: 'op-start',
        } as TimeEntry;
        const save = jest.fn();
        const service = makeService({
          timeEntriesRepo: makeTimeEntriesRepo({
            findOne: jest.fn().mockResolvedValue(existing),
            save,
          }),
        });

        const result = await service.switchTo(
          'org-1',
          'user-1',
          'project-1',
          undefined,
          TimeEntrySource.AGENT,
          'device-1',
          { startOperationId: 'op-start' },
        );

        expect(result.id).toBe('entry-already-switched');
        expect(save).not.toHaveBeenCalled();
      });
    });

    describe('a pause is a stop, and replays like one', () => {
      it('records the operation id it was given', async () => {
        const running = { ...runningEntry, deviceId: 'device-1' } as TimeEntry;
        const save = jest
          .fn()
          .mockImplementation((input: Partial<TimeEntry>) =>
            Promise.resolve({ id: 'entry-1', ...input } as TimeEntry),
          );
        const service = makeService({
          timeEntriesRepo: makeTimeEntriesRepo({
            // Nothing already written under that id; the entry it ends.
            findOne: jest
              .fn()
              .mockImplementation(
                (options?: { where?: Record<string, unknown> }) =>
                  Promise.resolve(
                    options?.where && 'stopOperationId' in options.where
                      ? null
                      : running,
                  ),
              ),
            save,
          }),
        });

        await service.pause('org-1', 'user-1', 'device-1', {
          operationId: 'op-pause',
        });

        // Without this the agent's write-ahead record has no name on the
        // server, and the replay that follows a lost response 404s.
        expect(save).toHaveBeenCalledWith(
          expect.objectContaining({ stopOperationId: 'op-pause' }),
        );
      });

      it('returns the entry a replayed pause already ended, rather than a 404', async () => {
        const existing = {
          ...runningEntry,
          id: 'entry-already-paused',
          endedAt: new Date('2026-01-01T10:00:00Z'),
          stopOperationId: 'op-pause',
        } as TimeEntry;
        const save = jest.fn();
        const service = makeService({
          timeEntriesRepo: makeTimeEntriesRepo({
            findOne: jest.fn().mockResolvedValue(existing),
            save,
          }),
        });

        const result = await service.pause('org-1', 'user-1', 'device-1', {
          operationId: 'op-pause',
        });

        expect(result.id).toBe('entry-already-paused');
        expect(save).not.toHaveBeenCalled();
      });
    });

    describe('backdating limits', () => {
      it('refuses a start dated further back than a device may reach', async () => {
        const service = makeService();

        await expect(
          service.start(
            'org-1',
            'user-1',
            'project-1',
            undefined,
            TimeEntrySource.AGENT,
            'device-1',
            new Date(Date.now() - 31 * DAY_MS),
          ),
        ).rejects.toBeInstanceOf(BadRequestException);
      });

      it('accepts a start backdated within reach — a fortnight with no connection is not suspicious', async () => {
        const service = makeService();
        const startedAt = new Date(Date.now() - 14 * DAY_MS);

        const result = await service.start(
          'org-1',
          'user-1',
          'project-1',
          undefined,
          TimeEntrySource.AGENT,
          'device-1',
          startedAt,
        );

        expect(result.startedAt).toEqual(startedAt);
      });
    });

    /**
     * A Device's times are its own to choose, and anyone with its token can
     * send a start weeks back. Refusing that would refuse real offline
     * hours, so the entry is tagged for an admin to look at instead.
     */
    describe('reported late', () => {
      async function deviceStart(
        startedAgoMs: number,
        options: { idleSeconds?: number; idleThresholdMinutes?: number } = {},
      ) {
        const create = jest.fn(
          (input: Partial<TimeEntry>) => input as TimeEntry,
        );
        const organisationsRepo = makeOrganisationsRepo();
        if (options.idleThresholdMinutes !== undefined) {
          (organisationsRepo.findOne as jest.Mock).mockResolvedValue({
            settings: {
              timezone: 'UTC',
              projectsEnabled: true,
              idleThresholdMinutes: options.idleThresholdMinutes,
            },
          });
        }
        const service = makeService({
          timeEntriesRepo: makeTimeEntriesRepo({
            create: create as unknown as Repository<TimeEntry>['create'],
          }),
          organisationsRepo,
        });
        await service.start(
          'org-1',
          'user-1',
          'project-1',
          undefined,
          TimeEntrySource.AGENT,
          'device-1',
          new Date(Date.now() - startedAgoMs),
          { idleSeconds: options.idleSeconds },
        );
        return create.mock.calls[0][0].reportedLateSeconds;
      }

      it('tags a device start the server hears about hours later', async () => {
        const late = await deviceStart(3 * 60 * 60 * 1000);
        expect(late).toBeGreaterThanOrEqual(3 * 60 * 60 - 1);
        expect(late).toBeLessThanOrEqual(3 * 60 * 60 + 1);
      });

      it('leaves a start a few minutes late untagged — a dropped connection', async () => {
        expect(await deviceStart(10 * 60 * 1000)).toBeNull();
      });

      it('does not count kept idle time, which is already shown as idle', async () => {
        const twoHours = 2 * 60 * 60;
        expect(
          await deviceStart(twoHours * 1000, { idleSeconds: twoHours - 60 }),
        ).toBeNull();
      });

      it('allows for a short sleep resumed from the last input, up to the idle threshold', async () => {
        expect(
          await deviceStart(25 * 60 * 1000, { idleThresholdMinutes: 30 }),
        ).toBeNull();
        expect(
          await deviceStart(45 * 60 * 1000, { idleThresholdMinutes: 30 }),
        ).toBeGreaterThan(0);
      });

      it('leaves a start at "now" untagged', async () => {
        const create = jest.fn(
          (input: Partial<TimeEntry>) => input as TimeEntry,
        );
        const service = makeService({
          timeEntriesRepo: makeTimeEntriesRepo({
            create: create as unknown as Repository<TimeEntry>['create'],
          }),
        });
        await service.start(
          'org-1',
          'user-1',
          'project-1',
          undefined,
          TimeEntrySource.AGENT,
          'device-1',
        );
        expect(create.mock.calls[0][0].reportedLateSeconds).toBeNull();
      });
    });

    describe('extending an entry the sweeper closed', () => {
      it('extends it to the stop the device actually made', async () => {
        const swept = sweptEntry(SWEPT_AGO_MS);
        // Nothing running; the device's latest entry is the swept one.
        const findOne = sweptRepoFindOne(swept);
        const save = jest.fn((input: Partial<TimeEntry>) =>
          Promise.resolve({ id: 'entry-1', ...input } as TimeEntry),
        );
        const service = makeService({
          timeEntriesRepo: makeTimeEntriesRepo({ findOne, save }),
        });
        const reallyStoppedAt = new Date(Date.now() - 60_000);

        const result = await service.stop(
          'org-1',
          'user-1',
          'device-1',
          reallyStoppedAt,
        );

        // Without this the person loses 09:30-13:00: three and a half
        // hours worked offline, truncated to the last heartbeat.
        expect(result.endedAt).toEqual(reallyStoppedAt);
        expect(save).toHaveBeenCalledWith(
          expect.objectContaining({ closedAsAbandoned: false }),
        );
      });

      // Everything past the sweeper's end is time the server is only now
      // hearing about.
      it('tags the extended entry as reported late, from the last heartbeat', async () => {
        const swept = sweptEntry(SWEPT_AGO_MS);
        const save = jest.fn((input: Partial<TimeEntry>) =>
          Promise.resolve({ id: 'entry-1', ...input } as TimeEntry),
        );
        const service = makeService({
          timeEntriesRepo: makeTimeEntriesRepo({
            findOne: sweptRepoFindOne(swept),
            save: save as unknown as Repository<TimeEntry>['save'],
          }),
        });

        await service.stop(
          'org-1',
          'user-1',
          'device-1',
          new Date(Date.now() - 60_000),
        );

        const saved = save.mock.calls[0][0];
        expect(saved.reportedLateSeconds).toBeGreaterThanOrEqual(
          SWEPT_AGO_MS / 1000 - 1,
        );
      });

      it('leaves an entry a person stopped alone', async () => {
        // Nothing the sweeper closed: every entry on this device was ended
        // by somebody, and none of those may be reopened.
        const findOne = sweptRepoFindOne(null);
        const service = makeService({
          timeEntriesRepo: makeTimeEntriesRepo({ findOne }),
        });

        await expect(
          service.stop(
            'org-1',
            'user-1',
            'device-1',
            new Date(Date.now() - 60_000),
          ),
        ).rejects.toBeInstanceOf(NotFoundException);
      });

      it('leaves the web alone - a closed browser has no offline stretch to report', async () => {
        const swept = sweptEntry(SWEPT_AGO_MS);
        const findOne = sweptRepoFindOne(swept);
        const service = makeService({
          timeEntriesRepo: makeTimeEntriesRepo({ findOne }),
        });

        await expect(
          service.stop('org-1', 'user-1', null, new Date(Date.now() - 60_000)),
        ).rejects.toBeInstanceOf(NotFoundException);
      });

      it('will not reach back past the backdating limit to revive something ancient', async () => {
        const swept = sweptEntry(31 * DAY_MS);
        const findOne = sweptRepoFindOne(swept);
        const service = makeService({
          timeEntriesRepo: makeTimeEntriesRepo({ findOne }),
        });

        await expect(
          service.stop('org-1', 'user-1', 'device-1'),
        ).rejects.toBeInstanceOf(NotFoundException);
      });

      /**
       * The crash prompt's "I was still working" answer starts a fresh
       * entry on this device, so the newest entry is no longer the swept
       * one. The queued stop arriving afterwards used to give up there and
       * 404 — reported to the person as hours that could not be saved,
       * which is exactly what they were, since the sweeper had already
       * truncated them to the last heartbeat.
       */
      it('extends it even when the device has started something since', async () => {
        const swept = sweptEntry(SWEPT_AGO_MS);
        const reallyStoppedAt = new Date(swept.endedAt!.getTime() + 60_000);
        const next = {
          ...runningEntry,
          id: 'entry-after-the-crash',
          deviceId: 'device-1',
          startedAt: new Date(reallyStoppedAt.getTime() + 60_000),
        } as TimeEntry;
        const save = jest
          .fn()
          .mockImplementation((input: Partial<TimeEntry>) =>
            Promise.resolve({ id: 'entry-1', ...input } as TimeEntry),
          );
        const service = makeService({
          timeEntriesRepo: makeTimeEntriesRepo({
            findOne: sweptRepoFindOne(swept, next),
            save,
          }),
        });

        const result = await service.stop(
          'org-1',
          'user-1',
          'device-1',
          reallyStoppedAt,
        );

        expect(result.endedAt).toEqual(reallyStoppedAt);
      });

      it('stops short of an entry it would overlap, rather than claiming the same minutes twice', async () => {
        const swept = sweptEntry(SWEPT_AGO_MS);
        const reallyStoppedAt = new Date(swept.endedAt!.getTime() + 120_000);
        const next = {
          ...runningEntry,
          id: 'entry-started-sooner',
          deviceId: 'device-1',
          // Begins before the stop being replayed: extending to it would
          // have two entries covering the same minute.
          startedAt: new Date(reallyStoppedAt.getTime() - 60_000),
        } as TimeEntry;
        const service = makeService({
          timeEntriesRepo: makeTimeEntriesRepo({
            findOne: sweptRepoFindOne(swept, next),
          }),
        });

        await expect(
          service.stop('org-1', 'user-1', 'device-1', reallyStoppedAt),
        ).rejects.toBeInstanceOf(NotFoundException);
      });

      it('allows a stop that just touches the next entry, which is what switch produces', async () => {
        const swept = sweptEntry(SWEPT_AGO_MS);
        const reallyStoppedAt = new Date(swept.endedAt!.getTime() + 60_000);
        const next = {
          ...runningEntry,
          id: 'entry-touching',
          deviceId: 'device-1',
          startedAt: reallyStoppedAt,
        } as TimeEntry;
        const service = makeService({
          timeEntriesRepo: makeTimeEntriesRepo({
            findOne: sweptRepoFindOne(swept, next),
          }),
        });

        const result = await service.stop(
          'org-1',
          'user-1',
          'device-1',
          reallyStoppedAt,
        );

        expect(result.endedAt).toEqual(reallyStoppedAt);
      });

      // The heartbeat outlives the stop it could not send, so the device's
      // time is routinely a minute earlier than the sweeper's guess.
      it('shortens an entry to a stop earlier than the sweeper guessed', async () => {
        const swept = sweptEntry(SWEPT_AGO_MS);
        const findOne = sweptRepoFindOne(swept);
        const service = makeService({
          timeEntriesRepo: makeTimeEntriesRepo({ findOne }),
        });
        const reallyStoppedAt = new Date(swept.endedAt!.getTime() - 60_000);

        const result = await service.stop(
          'org-1',
          'user-1',
          'device-1',
          reallyStoppedAt,
        );

        expect(result.endedAt).toEqual(reallyStoppedAt);
      });

      it('still refuses a stop that would end the entry before it began', async () => {
        const swept = sweptEntry(SWEPT_AGO_MS);
        const findOne = sweptRepoFindOne(swept);
        const service = makeService({
          timeEntriesRepo: makeTimeEntriesRepo({ findOne }),
        });

        await expect(
          service.stop(
            'org-1',
            'user-1',
            'device-1',
            new Date(swept.startedAt.getTime() - 1000),
          ),
        ).rejects.toBeInstanceOf(ConflictException);
      });
    });
  });

  describe('require reason', () => {
    const adminRepo = () =>
      makeMembershipsRepo({
        findOne: jest.fn().mockResolvedValue({
          id: 'm-1',
          role: MembershipRole.ADMIN,
        }),
      });

    it('refuses a manual entry without a reason while the setting is on', async () => {
      const service = makeService({
        membershipsRepo: adminRepo(),
        organisationsRepo: makeOrganisationsRepo('UTC', 'off', true),
      });

      await expect(
        service.createManual('org-1', 'user-1', 'project-1', {
          startedAt: '2026-01-01T09:00:00.000Z',
          endedAt: '2026-01-01T10:00:00.000Z',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('refuses deleting an entry without a reason while the setting is on', async () => {
      const service = makeService({
        membershipsRepo: adminRepo(),
        organisationsRepo: makeOrganisationsRepo('UTC', 'off', true),
        timeEntriesRepo: makeTimeEntriesRepo({
          findOne: jest.fn().mockResolvedValue({ ...runningEntry }),
        }),
      });

      await expect(
        service.remove('org-1', 'user-1', 'entry-running', { reason: '  ' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('accepts a manual entry with a reason', async () => {
      const save = jest.fn((entry: unknown) => Promise.resolve(entry));
      const service = makeService({
        membershipsRepo: adminRepo(),
        organisationsRepo: makeOrganisationsRepo('UTC', 'off', true),
        timeEntriesRepo: makeTimeEntriesRepo({ save }),
      });

      await service.createManual('org-1', 'user-1', 'project-1', {
        startedAt: '2026-01-01T09:00:00.000Z',
        endedAt: '2026-01-01T10:00:00.000Z',
        reason: 'Forgot to start the timer',
      });

      expect(save).toHaveBeenCalled();
    });
  });

  describe('allowed apps', () => {
    it('refuses a web timer when the member is restricted to the desktop app', async () => {
      const service = makeService({
        membershipsRepo: makeMembershipsRepo({
          findOne: jest.fn().mockResolvedValue({
            id: 'm-1',
            role: MembershipRole.MEMBER,
            allowedApps: 'desktop_only',
          }),
        }),
      });

      await expect(
        service.start(
          'org-1',
          'user-1',
          'project-1',
          undefined,
          TimeEntrySource.WEB,
          null,
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('re-reads the organisation setting on every start, never a cached one', async () => {
      let allowedApps = 'mobile_only';
      const service = makeService({
        organisationsRepo: {
          findOne: jest.fn().mockImplementation(() =>
            Promise.resolve({
              settings: { timezone: 'UTC', allowedApps, projectsEnabled: true },
            }),
          ),
        } as unknown as Repository<Organisation>,
      });
      const startWeb = () =>
        service.start(
          'org-1',
          'user-1',
          'project-1',
          undefined,
          TimeEntrySource.WEB,
          null,
        );

      await expect(startWeb()).rejects.toBeInstanceOf(ForbiddenException);

      allowedApps = 'all';

      await expect(startWeb()).resolves.toBeDefined();
    });

    it('stops a running web timer when the setting no longer permits it', async () => {
      const { dataSource, update } = makeDataSource();
      const service = makeService({
        timeEntriesRepo: makeTimeEntriesRepo({
          find: jest.fn().mockResolvedValue([
            {
              id: 'entry-1',
              source: TimeEntrySource.WEB,
              membership: { allowedApps: null },
            },
          ]),
        }),
        organisationsRepo: {
          findOne: jest.fn().mockResolvedValue({
            settings: { allowedApps: 'desktop_only' },
          }),
        } as unknown as Repository<Organisation>,
        dataSource,
      });

      await expect(service.stopEntriesDisallowedByApps('org-1')).resolves.toBe(
        1,
      );
      // Open pauses closed, then the entries ended.
      expect(update).toHaveBeenCalledTimes(2);
    });

    it('records that the allowed-apps setting ended the entry', async () => {
      const { dataSource, update } = makeDataSource();
      const service = makeService({
        timeEntriesRepo: makeTimeEntriesRepo({
          find: jest.fn().mockResolvedValue([
            {
              id: 'entry-1',
              source: TimeEntrySource.WEB,
              membership: { allowedApps: null },
            },
          ]),
        }),
        organisationsRepo: {
          findOne: jest.fn().mockResolvedValue({
            settings: { allowedApps: 'desktop_only' },
          }),
        } as unknown as Repository<Organisation>,
        dataSource,
      });

      await service.stopEntriesDisallowedByApps('org-1');

      expect(update).toHaveBeenCalledWith(
        TimeEntry,
        expect.anything(),
        expect.objectContaining({ stopReason: 'app_not_allowed' }),
      );
    });

    it('leaves a running agent timer alone under the same setting', async () => {
      const { dataSource, update } = makeDataSource();
      const service = makeService({
        timeEntriesRepo: makeTimeEntriesRepo({
          find: jest.fn().mockResolvedValue([
            {
              id: 'entry-1',
              source: TimeEntrySource.AGENT,
              membership: { allowedApps: null },
            },
          ]),
        }),
        organisationsRepo: {
          findOne: jest.fn().mockResolvedValue({
            settings: { allowedApps: 'desktop_only' },
          }),
        } as unknown as Repository<Organisation>,
        dataSource,
      });

      await expect(service.stopEntriesDisallowedByApps('org-1')).resolves.toBe(
        0,
      );
      expect(update).not.toHaveBeenCalled();
    });

    it('refuses a switch the member may not run, as a start would be', async () => {
      const service = makeService({
        membershipsRepo: makeMembershipsRepo({
          findOne: jest.fn().mockResolvedValue({
            id: 'm-1',
            role: MembershipRole.MEMBER,
            allowedApps: 'mobile_only',
          }),
        }),
      });

      await expect(
        service.switchTo(
          'org-1',
          'user-1',
          'project-1',
          undefined,
          TimeEntrySource.WEB,
          null,
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('refuses a web switch onto a different project than a running device', async () => {
      const service = makeService({
        timeEntriesRepo: makeTimeEntriesRepo({
          find: jest.fn().mockResolvedValue([
            {
              ...runningEntry,
              deviceId: 'device-1',
              projectId: 'project-other',
            },
          ]),
        }),
      });

      await expect(
        service.switchTo(
          'org-1',
          'user-1',
          'project-1',
          undefined,
          TimeEntrySource.WEB,
          null,
        ),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('allows the desktop agent under the same restriction', async () => {
      const save = jest.fn((entry: unknown) => Promise.resolve(entry));
      const service = makeService({
        timeEntriesRepo: makeTimeEntriesRepo({ save }),
        membershipsRepo: makeMembershipsRepo({
          findOne: jest.fn().mockResolvedValue({
            id: 'm-1',
            role: MembershipRole.MEMBER,
            allowedApps: 'desktop_only',
          }),
        }),
      });

      await service.start(
        'org-1',
        'user-1',
        'project-1',
        undefined,
        TimeEntrySource.AGENT,
        'device-1',
      );

      expect(save).toHaveBeenCalled();
    });
  });

  describe('work time limits', () => {
    const TODAY = new Date().getDay();
    const NOT_TODAY = [(TODAY + 1) % 7, (TODAY + 2) % 7];

    function makeOrgRepo(settings: Record<string, unknown>) {
      return {
        findOne: jest.fn().mockResolvedValue({
          settings: { timezone: 'UTC', projectsEnabled: true, ...settings },
        }),
      } as unknown as Repository<Organisation>;
    }

    /** Only the limit's own lookup filters `startedAt`, so only it sees
     * `worked`. */
    function makeEntriesRepoFor(worked: Partial<TimeEntry>[]) {
      const save = jest.fn((entry: unknown) => Promise.resolve(entry));
      const repo = makeTimeEntriesRepo({
        save,
        find: jest.fn((options: { where?: Record<string, unknown> }) =>
          Promise.resolve(
            options.where && 'startedAt' in options.where ? worked : [],
          ),
        ),
      });
      return { repo, save };
    }

    const runningNow = {
      id: 'running-1',
      membershipId: 'm-1',
      deviceId: null,
      projectId: 'project-1',
      startedAt: new Date(Date.now() - 60 * 1000),
      endedAt: null,
      project: { name: 'Website', colour: 'blue' },
    } as unknown as TimeEntry;

    /** The running lookup filters `endedAt`; the limit's filters `startedAt`. */
    function makePollRepo(worked: TimeEntry[]) {
      return makeTimeEntriesRepo({
        find: jest.fn((options: { where?: Record<string, unknown> }) =>
          Promise.resolve(
            options.where && 'startedAt' in options.where
              ? worked
              : [runningNow],
          ),
        ),
      });
    }

    const twoHoursToday = [
      {
        id: 'worked-1',
        startedAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
        endedAt: new Date(),
      } as unknown as TimeEntry,
    ];

    function start(service: ReturnType<typeof makeService>) {
      return service.start(
        'org-1',
        'user-1',
        'project-1',
        undefined,
        TimeEntrySource.WEB,
        null,
      );
    }

    it('refuses a timer on a day tracking is switched off', async () => {
      const service = makeService({
        organisationsRepo: makeOrgRepo({ trackingDisabledDays: [TODAY] }),
      });

      await expect(start(service)).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('allows a day that is not switched off', async () => {
      const { repo, save } = makeEntriesRepoFor([]);
      const service = makeService({
        organisationsRepo: makeOrgRepo({ trackingDisabledDays: NOT_TODAY }),
        timeEntriesRepo: repo,
      });

      await start(service);

      expect(save).toHaveBeenCalled();
    });

    it('ends a running timer on the poll that notices the limit', async () => {
      const { dataSource, update } = makeDataSource();
      const service = makeService({
        organisationsRepo: makeOrgRepo({ dailyLimitHours: 1 }),
        timeEntriesRepo: makePollRepo(twoHoursToday),
        dataSource,
      });

      const current = await service.currentForAccount('org-1', 'user-1');

      expect(current.limitReached).toEqual({ kind: 'daily', limitHours: 1 });
      // Open pauses closed, then the entries ended.
      expect(update).toHaveBeenCalledTimes(2);
    });

    it('records that the limit ended the entry, and which one', async () => {
      const { dataSource, update } = makeDataSource();
      const service = makeService({
        organisationsRepo: makeOrgRepo({ dailyLimitHours: 1 }),
        timeEntriesRepo: makePollRepo(twoHoursToday),
        dataSource,
      });

      await service.currentForAccount('org-1', 'user-1');

      expect(update).toHaveBeenCalledWith(
        TimeEntry,
        expect.anything(),
        expect.objectContaining({ stopReason: 'daily_limit' }),
      );
    });

    // The web and the agent each poll every fifteen seconds; the limits,
    // zone and week start all live on the one Organisation row.
    it('reads the Organisation once per poll', async () => {
      const { dataSource } = makeDataSource();
      const organisationsRepo = makeOrgRepo({
        dailyLimitHours: 8,
        weeklyLimitHours: 40,
      });
      const findOne = jest.spyOn(organisationsRepo, 'findOne');
      const service = makeService({
        organisationsRepo,
        timeEntriesRepo: makePollRepo(twoHoursToday),
        dataSource,
      });

      await service.currentForAccount('org-1', 'user-1');

      expect(findOne).toHaveBeenCalledTimes(1);
    });

    it('reports nothing while the limit is not reached', async () => {
      const { dataSource, update } = makeDataSource();
      const service = makeService({
        organisationsRepo: makeOrgRepo({ dailyLimitHours: 8 }),
        timeEntriesRepo: makePollRepo(twoHoursToday),
        dataSource,
      });

      const current = await service.currentForAccount('org-1', 'user-1');

      expect(current.limitReached).toBeUndefined();
      expect(update).not.toHaveBeenCalled();
    });

    it('refuses once the daily limit is already reached', async () => {
      const { repo } = makeEntriesRepoFor(twoHoursToday);
      const service = makeService({
        organisationsRepo: makeOrgRepo({ dailyLimitHours: 1 }),
        timeEntriesRepo: repo,
      });

      await expect(start(service)).rejects.toBeInstanceOf(ForbiddenException);
    });

    describe('switching', () => {
      // The web timer: on the web, `deviceId` is null.
      const webTimer = {
        id: 'web-timer',
        membershipId: 'm-1',
        deviceId: null,
        projectId: 'project-1',
        taskId: null,
        startedAt: new Date(Date.now() - 60 * 1000),
        endedAt: null,
      } as unknown as TimeEntry;

      /** `running` answers the running lookup; `worked` the limit's own,
       * the only one that filters `startedAt`. */
      function makeSwitchRepo(
        running: TimeEntry[],
        worked: Partial<TimeEntry>[] = [],
      ) {
        return makeTimeEntriesRepo({
          find: jest.fn((options: { where?: Record<string, unknown> }) =>
            Promise.resolve(
              options.where && 'startedAt' in options.where ? worked : running,
            ),
          ),
        });
      }

      function switchTo(
        service: ReturnType<typeof makeService>,
        projectId = 'project-1',
        options: { startOperationId?: string } = {},
      ) {
        return service.switchTo(
          'org-1',
          'user-1',
          projectId,
          undefined,
          TimeEntrySource.WEB,
          null,
          options,
        );
      }

      it('refuses to start tracking on a day tracking is switched off', async () => {
        const { dataSource, transaction } = makeDataSource();
        const service = makeService({
          organisationsRepo: makeOrgRepo({ trackingDisabledDays: [TODAY] }),
          timeEntriesRepo: makeSwitchRepo([]),
          dataSource,
        });

        await expect(switchTo(service)).rejects.toBeInstanceOf(
          ForbiddenException,
        );
        expect(transaction).not.toHaveBeenCalled();
      });

      it('refuses a switch to another project once the daily limit is reached, leaving the timer running', async () => {
        const { dataSource, transaction } = makeDataSource();
        const service = makeService({
          organisationsRepo: makeOrgRepo({ dailyLimitHours: 1 }),
          timeEntriesRepo: makeSwitchRepo([webTimer], twoHoursToday),
          dataSource,
        });

        await expect(switchTo(service, 'project-2')).rejects.toBeInstanceOf(
          ForbiddenException,
        );
        expect(transaction).not.toHaveBeenCalled();
      });

      it('refuses once the weekly limit is reached', async () => {
        const { dataSource, transaction } = makeDataSource();
        const service = makeService({
          organisationsRepo: makeOrgRepo({ weeklyLimitHours: 1 }),
          timeEntriesRepo: makeSwitchRepo([webTimer], twoHoursToday),
          dataSource,
        });

        await expect(switchTo(service, 'project-2')).rejects.toBeInstanceOf(
          ForbiddenException,
        );
        expect(transaction).not.toHaveBeenCalled();
      });

      it('treats another Task on the same Project as new tracking', async () => {
        const service = makeService({
          organisationsRepo: makeOrgRepo({ trackingDisabledDays: [TODAY] }),
          timeEntriesRepo: makeSwitchRepo([{ ...webTimer, taskId: 'task-1' }]),
        });

        await expect(switchTo(service)).rejects.toBeInstanceOf(
          ForbiddenException,
        );
      });

      it('lets this Device continue its own timer — the split the agent makes at midnight', async () => {
        const { dataSource, transaction } = makeDataSource();
        const service = makeService({
          organisationsRepo: makeOrgRepo({ trackingDisabledDays: [TODAY] }),
          timeEntriesRepo: makeSwitchRepo([webTimer]),
          dataSource,
        });

        await switchTo(service);

        expect(transaction).toHaveBeenCalled();
      });

      it('checks a switch that resumes a paused timer', async () => {
        const service = makeService({
          organisationsRepo: makeOrgRepo({ trackingDisabledDays: [TODAY] }),
          timeEntriesRepo: makeSwitchRepo([webTimer]),
          timeEntryPausesRepo: makeTimeEntryPausesRepo({
            findOne: jest.fn().mockResolvedValue({
              timeEntryId: 'web-timer',
              pausedAt: new Date(),
              resumedAt: null,
            }),
          }),
        });

        await expect(switchTo(service)).rejects.toBeInstanceOf(
          ForbiddenException,
        );
      });

      it('checks the same Project when it is running only on another Device', async () => {
        const service = makeService({
          organisationsRepo: makeOrgRepo({ trackingDisabledDays: [TODAY] }),
          timeEntriesRepo: makeSwitchRepo([
            { ...webTimer, deviceId: 'device-1' },
          ]),
        });

        await expect(switchTo(service)).rejects.toBeInstanceOf(
          ForbiddenException,
        );
      });

      it('answers a replayed switch with what it wrote, even on a day tracking is off', async () => {
        const { dataSource, transaction } = makeDataSource();
        const service = makeService({
          organisationsRepo: makeOrgRepo({ trackingDisabledDays: [TODAY] }),
          timeEntriesRepo: makeTimeEntriesRepo({
            findOne: jest.fn().mockResolvedValue({ ...webTimer }),
          }),
          dataSource,
        });

        const result = await switchTo(service, 'project-1', {
          startOperationId: 'op-1',
        });

        expect(result.id).toBe('web-timer');
        expect(transaction).not.toHaveBeenCalled();
      });
    });

    describe('where the weekly limit counts from', () => {
      // The week start used to be read in the server's timezone, so it only
      // went wrong when that differed from the organisation's. Tests run
      // with the server in UTC, as production does (jest.global-setup.js),
      // so these fail on a machine set to Madagascar time too.
      afterEach(() => {
        jest.useRealTimers();
      });

      async function weeklyWindowStart(
        now: string,
        settings: Record<string, unknown>,
      ): Promise<string> {
        jest.useFakeTimers({
          now: new Date(now),
          doNotFake: [
            'nextTick',
            'setImmediate',
            'clearImmediate',
            'setTimeout',
            'clearTimeout',
            'setInterval',
            'clearInterval',
            'queueMicrotask',
          ],
        });
        const find = jest.fn().mockResolvedValue([]);
        const service = makeService({
          organisationsRepo: makeOrgRepo({ weeklyLimitHours: 40, ...settings }),
          timeEntriesRepo: makeTimeEntriesRepo({
            find,
            save: jest.fn((entry: unknown) => Promise.resolve(entry)),
          }),
        });

        await start(service);

        const where = find.mock.calls
          .map(
            ([options]) =>
              (options as { where?: Record<string, unknown> }).where,
          )
          .find((clause) => clause !== undefined && 'startedAt' in clause);
        return (where!.startedAt as FindOperator<Date>).value.toISOString();
      }

      it('starts on Monday midnight in Madagascar, not the Tuesday before', async () => {
        // Monday 2 Nov, 09:00 EAT.
        await expect(
          weeklyWindowStart('2026-11-02T06:00:00Z', {
            timezone: 'Indian/Antananarivo',
          }),
        ).resolves.toBe('2026-11-01T21:00:00.000Z');
      });

      it('still counts Monday on the Sunday night that ends the week', async () => {
        // Sunday 8 Nov, 23:00 EAT.
        await expect(
          weeklyWindowStart('2026-11-08T20:00:00Z', {
            timezone: 'Indian/Antananarivo',
          }),
        ).resolves.toBe('2026-11-01T21:00:00.000Z');
      });

      it('starts on Sunday midnight for an organisation whose week starts on Sunday', async () => {
        await expect(
          weeklyWindowStart('2026-11-02T06:00:00Z', {
            timezone: 'Indian/Antananarivo',
            weekStartsOn: 'sunday',
          }),
        ).resolves.toBe('2026-10-31T21:00:00.000Z');
      });

      it('starts on Monday midnight west of UTC too', async () => {
        // Monday 2 Nov, 08:00 EST.
        await expect(
          weeklyWindowStart('2026-11-02T13:00:00Z', {
            timezone: 'America/New_York',
          }),
        ).resolves.toBe('2026-11-02T05:00:00.000Z');
      });

      it('keeps the week start on midnight across a daylight-saving change', async () => {
        // Wednesday 4 Nov, noon EST; clocks went back on Sunday 1 Nov, so
        // that Sunday's midnight was still EDT (UTC-4).
        await expect(
          weeklyWindowStart('2026-11-04T17:00:00Z', {
            timezone: 'America/New_York',
            weekStartsOn: 'sunday',
          }),
        ).resolves.toBe('2026-11-01T04:00:00.000Z');
      });
    });

    it('does not treat expected weekly hours as a cap', async () => {
      const { repo, save } = makeEntriesRepoFor(twoHoursToday);
      const service = makeService({
        // A one-hour target, two hours worked, and no limit set.
        organisationsRepo: makeOrgRepo({ expectedWeeklyHours: 1 }),
        timeEntriesRepo: repo,
      });

      await start(service);

      expect(save).toHaveBeenCalled();
    });
  });

  describe('createManual', () => {
    // Manual entry is admin-only, so every baseline case here needs an
    // admin caller — a plain member can't reach any of this code.
    function makeAdminMembershipsRepo() {
      return makeMembershipsRepo({
        findOne: jest.fn().mockResolvedValue({
          id: 'm-admin',
          role: MembershipRole.ADMIN,
          timesheetModifyTime: 'add_edit',
        }),
      });
    }

    it('lets a member granted the Modify time exception add one for themselves', async () => {
      const save = jest.fn((entry: unknown) => Promise.resolve(entry));
      const service = makeService({
        membershipsRepo: makeMembershipsRepo({
          findOne: jest.fn().mockResolvedValue({
            id: 'm-1',
            role: MembershipRole.MEMBER,
            timesheetModifyTime: 'add_edit',
          }),
        }),
        projectMembershipsRepo: makeProjectMembershipsRepo({
          findOne: jest.fn().mockResolvedValue({ id: 'pm-1', role: 'member' }),
        }),
        timeEntriesRepo: makeTimeEntriesRepo({ save }),
      });

      await service.createManual('org-1', 'user-1', 'project-1', {
        startedAt: '2026-01-01T09:00:00.000Z',
        endedAt: '2026-01-01T10:00:00.000Z',
      });

      expect(save).toHaveBeenCalled();
    });

    it('still refuses a member without the exception', async () => {
      const service = makeService({
        membershipsRepo: makeMembershipsRepo({
          findOne: jest.fn().mockResolvedValue({
            id: 'm-1',
            role: MembershipRole.MEMBER,
            timesheetModifyTime: null,
          }),
        }),
      });

      await expect(
        service.createManual('org-1', 'user-1', 'project-1', {
          startedAt: '2026-01-01T09:00:00.000Z',
          endedAt: '2026-01-01T10:00:00.000Z',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('refuses a span that overlaps time already tracked on a device', async () => {
      // The reason manual gets its own scope: a manual entry has no Device,
      // a tracked one does, so a device-scoped check would never see this.
      const service = makeService({
        membershipsRepo: makeAdminMembershipsRepo(),
        timeEntriesRepo: makeTimeEntriesRepo({
          findOne: jest.fn().mockResolvedValue({
            ...runningEntry,
            deviceId: 'device-a',
            endedAt: new Date('2026-01-01T10:30:00.000Z'),
          }),
        }),
      });

      await expect(
        service.createManual('org-1', 'user-1', 'project-1', {
          startedAt: '2026-01-01T09:00:00.000Z',
          endedAt: '2026-01-01T10:00:00.000Z',
        }),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    /**
     * Creating excludes no entry, because none exists yet. Passing an empty
     * string instead of omitting the clause reached Postgres as a uuid and
     * failed the whole request with a 500 — invisible to a mocked repository,
     * so this asserts the shape of the query rather than its result.
     */
    it('searches without excluding any entry id', async () => {
      const findOne = jest.fn().mockResolvedValue(null);
      const service = makeService({
        membershipsRepo: makeAdminMembershipsRepo(),
        timeEntriesRepo: makeTimeEntriesRepo({ findOne }),
      });

      await service.createManual('org-1', 'user-1', 'project-1', {
        startedAt: '2026-01-01T09:00:00.000Z',
        endedAt: '2026-01-01T10:00:00.000Z',
      });

      const [[query]] = findOne.mock.calls as [[{ where: object[] }]];
      const where = query.where;
      for (const clause of where) {
        expect(clause).not.toHaveProperty('id');
      }
    });

    it('allows a span with nothing else in the way', async () => {
      const service = makeService({
        membershipsRepo: makeAdminMembershipsRepo(),
        timeEntriesRepo: makeTimeEntriesRepo({
          findOne: jest.fn().mockResolvedValue(null),
        }),
      });

      await expect(
        service.createManual('org-1', 'user-1', 'project-1', {
          startedAt: '2026-01-01T09:00:00.000Z',
          endedAt: '2026-01-01T10:00:00.000Z',
        }),
      ).resolves.toBeDefined();
    });

    it('creates a completed entry with source=manual and records an audit log entry', async () => {
      const { auditLogService, record } = makeAuditLogService();
      const service = makeService({
        auditLogService,
        membershipsRepo: makeAdminMembershipsRepo(),
      });

      const result = await service.createManual(
        'org-1',
        'user-1',
        'project-1',
        {
          startedAt: '2026-01-01T09:00:00.000Z',
          endedAt: '2026-01-01T10:00:00.000Z',
        },
      );

      expect(result.source).toBe(TimeEntrySource.MANUAL);
      expect(result.endedAt).not.toBeNull();
      expect(record).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: 'time_entry.created_manually' }),
      );
    });

    it('rejects an end time before the start time', async () => {
      const service = makeService({
        membershipsRepo: makeAdminMembershipsRepo(),
      });

      await expect(
        service.createManual('org-1', 'user-1', 'project-1', {
          startedAt: '2026-01-01T10:00:00.000Z',
          endedAt: '2026-01-01T09:00:00.000Z',
        }),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('rejects an end time in the future', async () => {
      const service = makeService({
        membershipsRepo: makeAdminMembershipsRepo(),
      });

      await expect(
        service.createManual('org-1', 'user-1', 'project-1', {
          startedAt: '2026-01-01T09:00:00.000Z',
          endedAt: new Date(Date.now() + 60_000).toISOString(),
        }),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    // Note there's deliberately no "allowed caller without project access"
    // case: the only role that may create manually is admin, and an admin
    // always clears assertProjectAccess, so that combination describes
    // nobody.
    it('rejects a plain member logging their own time manually', async () => {
      const projectMembershipsRepo = makeProjectMembershipsRepo({
        findOne: jest.fn().mockResolvedValue({ id: 'pm-1', role: 'member' }),
      });
      const service = makeService({ projectMembershipsRepo });

      await expect(
        service.createManual('org-1', 'user-1', 'project-1', {
          startedAt: '2026-01-01T09:00:00.000Z',
          endedAt: '2026-01-01T10:00:00.000Z',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('rejects a manager logging their own time manually', async () => {
      const service = makeService({
        membershipsRepo: makeMembershipsRepo({
          findOne: jest.fn().mockResolvedValue({
            id: 'm-manager',
            role: MembershipRole.MANAGER,
          }),
        }),
      });

      await expect(
        service.createManual('org-1', 'manager-1', 'project-1', {
          startedAt: '2026-01-01T09:00:00.000Z',
          endedAt: '2026-01-01T10:00:00.000Z',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    describe('logging for someone else (dto.membershipId)', () => {
      // Distinguishes the caller lookup (by userId) from the target lookup
      // (by membership id) — the shared default mock returns one fixed
      // membership regardless of query, which isn't enough here.
      function makeMembershipsRepoFor(
        caller: { id: string; role: MembershipRole },
        target: { id: string } | null,
      ) {
        return {
          findOne: jest.fn(
            (options: { where: { userId?: string; id?: string } }) => {
              if (options.where.userId) {
                return Promise.resolve(caller);
              }
              return Promise.resolve(
                target && options.where.id === target.id ? target : null,
              );
            },
          ),
        } as unknown as Repository<Membership>;
      }

      it('rejects a plain project member from logging time for someone else', async () => {
        const membershipsRepo = makeMembershipsRepoFor(
          { id: 'm-1', role: MembershipRole.MEMBER },
          { id: 'm-2' },
        );
        // Their own ProjectMembership exists and they're on the project —
        // irrelevant now, since the org-admin gate rejects them before any
        // project-level tier is consulted.
        const projectMembershipsRepo = makeProjectMembershipsRepo({
          findOne: jest.fn().mockResolvedValue({ id: 'pm-1', role: 'member' }),
        });
        const service = makeService({
          membershipsRepo,
          projectMembershipsRepo,
        });

        await expect(
          service.createManual('org-1', 'user-1', 'project-1', {
            membershipId: 'm-2',
            startedAt: '2026-01-01T09:00:00.000Z',
            endedAt: '2026-01-01T10:00:00.000Z',
          }),
        ).rejects.toBeInstanceOf(ForbiddenException);
      });

      // Project-manager tier lets you log for teammates, but only once Modify
      // time lets you add time at all.
      it('rejects a project manager without Modify time logging time for a teammate', async () => {
        const membershipsRepo = makeMembershipsRepoFor(
          { id: 'm-1', role: MembershipRole.MEMBER },
          { id: 'm-2' },
        );
        const projectMembershipsRepo = makeProjectMembershipsRepo({
          findOne: jest.fn().mockResolvedValue({ id: 'pm-1', role: 'manager' }),
        });
        const service = makeService({
          membershipsRepo,
          projectMembershipsRepo,
        });

        await expect(
          service.createManual('org-1', 'user-1', 'project-1', {
            membershipId: 'm-2',
            startedAt: '2026-01-01T09:00:00.000Z',
            endedAt: '2026-01-01T10:00:00.000Z',
          }),
        ).rejects.toBeInstanceOf(ForbiddenException);
      });

      it('lets a project manager with Modify time log time for anyone on their project', async () => {
        const membershipsRepo = makeMembershipsRepoFor(
          {
            id: 'm-1',
            role: MembershipRole.MEMBER,
            timesheetModifyTime: 'add_edit',
          },
          { id: 'm-2', role: MembershipRole.MEMBER },
        );
        const projectMembershipsRepo = makeProjectMembershipsRepo({
          findOne: jest.fn().mockResolvedValue({ id: 'pm-1', role: 'manager' }),
        });
        const service = makeService({
          membershipsRepo,
          projectMembershipsRepo,
        });

        const result = await service.createManual(
          'org-1',
          'user-1',
          'project-1',
          {
            membershipId: 'm-2',
            startedAt: '2026-01-01T09:00:00.000Z',
            endedAt: '2026-01-01T10:00:00.000Z',
          },
        );

        expect(result.membershipId).toBe('m-2');
      });

      describe('a project manager who is a plain member', () => {
        const projectManager = {
          id: 'm-pm',
          role: MembershipRole.MEMBER,
          timesheetModifyTime: 'add_edit',
        } as const;

        /** The caller manages project-1; `rows` gives everyone else's. */
        function projectMembershipsFor(rows: Record<string, string>) {
          return makeProjectMembershipsRepo({
            findOne: jest.fn((options: { where: { membershipId: string } }) => {
              const id = options.where.membershipId;
              if (id === 'm-pm') {
                return Promise.resolve({ id: 'pm-pm', role: 'manager' });
              }
              return Promise.resolve(
                rows[id] ? { id: `pm-${id}`, role: rows[id] } : null,
              );
            }),
          });
        }

        function addFor(
          target: { id: string; role: MembershipRole },
          options: {
            projectRoles?: Record<string, string>;
            onProjectTeam?: boolean;
          } = {},
        ) {
          const service = makeService({
            membershipsRepo: makeMembershipsRepoFor(projectManager, target),
            projectMembershipsRepo: projectMembershipsFor(
              options.projectRoles ?? {},
            ),
            projectTeamsRepo: makeProjectTeamsRepo(
              jest
                .fn()
                .mockResolvedValue(
                  options.onProjectTeam ? { id: 'project-team-1' } : null,
                ),
            ),
          });
          return service.createManual('org-1', 'user-1', 'project-1', {
            membershipId: target.id,
            startedAt: '2026-01-01T09:00:00.000Z',
            endedAt: '2026-01-01T10:00:00.000Z',
          });
        }

        // The ticket's case: an admin may track on any Project, which used
        // to be all it took — even with no connection to this one.
        it("can't add time to an org admin's timesheet", async () => {
          await expect(
            addFor({ id: 'm-admin', role: MembershipRole.ADMIN }),
          ).rejects.toBeInstanceOf(ForbiddenException);
        });

        it("can't add time to an org manager's timesheet, even one on the project", async () => {
          await expect(
            addFor(
              { id: 'm-manager', role: MembershipRole.MANAGER },
              { projectRoles: { 'm-manager': 'member' } },
            ),
          ).rejects.toBeInstanceOf(ForbiddenException);
        });

        it("can't add time for a member who isn't on the project", async () => {
          await expect(
            addFor({ id: 'm-elsewhere', role: MembershipRole.MEMBER }),
          ).rejects.toBeInstanceOf(ForbiddenException);
        });

        it('can add time for a member on the project through a team', async () => {
          const result = await addFor(
            { id: 'm-team', role: MembershipRole.MEMBER },
            { onProjectTeam: true },
          );

          expect(result.membershipId).toBe('m-team');
        });
      });

      // Holding both reaches keeps both: managing a Project must not narrow
      // what an admin could already do.
      it('lets an admin who also manages the project add time for another admin', async () => {
        const service = makeService({
          membershipsRepo: makeMembershipsRepoFor(
            { id: 'm-admin', role: MembershipRole.ADMIN },
            { id: 'm-admin-2', role: MembershipRole.ADMIN } as never,
          ),
          projectMembershipsRepo: makeProjectMembershipsRepo({
            findOne: jest
              .fn()
              .mockResolvedValue({ id: 'pm-1', role: 'manager' }),
          }),
        });

        const result = await service.createManual(
          'org-1',
          'admin-1',
          'project-1',
          {
            membershipId: 'm-admin-2',
            startedAt: '2026-01-01T09:00:00.000Z',
            endedAt: '2026-01-01T10:00:00.000Z',
          },
        );

        expect(result.membershipId).toBe('m-admin-2');
      });

      // How an admin fills an untracked gap on a member's timesheet: the
      // entry is attributed to that member, while the audit row records
      // the admin as the actor.
      it('attributes a delegated entry to the target and the audit row to the admin', async () => {
        const membershipsRepo = makeMembershipsRepoFor(
          {
            id: 'm-admin',
            role: MembershipRole.ADMIN,
            timesheetModifyTime: 'add_edit',
          },
          { id: 'm-2' },
        );
        const projectMembershipsRepo = makeProjectMembershipsRepo({
          findOne: jest.fn().mockResolvedValue({ id: 'pm-2' }),
        });
        const { auditLogService, record } = makeAuditLogService();
        const service = makeService({
          membershipsRepo,
          projectMembershipsRepo,
          auditLogService,
        });

        const result = await service.createManual(
          'org-1',
          'admin-1',
          'project-1',
          {
            membershipId: 'm-2',
            startedAt: '2026-01-01T09:00:00.000Z',
            endedAt: '2026-01-01T10:00:00.000Z',
          },
        );

        expect(result.membershipId).toBe('m-2');
        expect(record).toHaveBeenCalledTimes(1);
        const call = record.mock.calls[0] as [
          unknown,
          {
            action: string;
            actorUserId: string;
            metadata: { membershipId: string };
          },
        ];
        expect(call[1].action).toBe('time_entry.created_manually');
        expect(call[1].actorUserId).toBe('admin-1');
        expect(call[1].metadata.membershipId).toBe('m-2');
      });

      it('lets an org admin log time for someone else without needing their own ProjectMembership', async () => {
        const membershipsRepo = makeMembershipsRepoFor(
          {
            id: 'm-admin',
            role: MembershipRole.ADMIN,
            timesheetModifyTime: 'add_edit',
          },
          { id: 'm-2' },
        );
        const projectMembershipsRepo = makeProjectMembershipsRepo({
          // The target's own access check still runs — give them one.
          findOne: jest.fn().mockResolvedValue({ id: 'pm-2' }),
        });
        const service = makeService({
          membershipsRepo,
          projectMembershipsRepo,
        });

        const result = await service.createManual(
          'org-1',
          'admin-1',
          'project-1',
          {
            membershipId: 'm-2',
            startedAt: '2026-01-01T09:00:00.000Z',
            endedAt: '2026-01-01T10:00:00.000Z',
          },
        );

        expect(result.membershipId).toBe('m-2');
      });

      it('rejects logging time for a target who has no access to the project', async () => {
        const membershipsRepo = makeMembershipsRepoFor(
          {
            id: 'm-admin',
            role: MembershipRole.ADMIN,
            timesheetModifyTime: 'add_edit',
          },
          { id: 'm-2' },
        );
        const projectMembershipsRepo = makeProjectMembershipsRepo({
          findOne: jest.fn().mockResolvedValue(null),
        });
        const projectTeamsRepo = makeProjectTeamsRepo(
          jest.fn().mockResolvedValue(null),
        );
        const service = makeService({
          membershipsRepo,
          projectMembershipsRepo,
          projectTeamsRepo,
        });

        await expect(
          service.createManual('org-1', 'admin-1', 'project-1', {
            membershipId: 'm-2',
            startedAt: '2026-01-01T09:00:00.000Z',
            endedAt: '2026-01-01T10:00:00.000Z',
          }),
        ).rejects.toBeInstanceOf(ForbiddenException);
      });

      it('rejects a membershipId that names no active membership in the organisation', async () => {
        const membershipsRepo = makeMembershipsRepoFor(
          {
            id: 'm-1',
            role: MembershipRole.ADMIN,
            timesheetModifyTime: 'add_edit',
          },
          null,
        );
        const service = makeService({ membershipsRepo });

        await expect(
          service.createManual('org-1', 'admin-1', 'project-1', {
            membershipId: 'm-missing',
            startedAt: '2026-01-01T09:00:00.000Z',
            endedAt: '2026-01-01T10:00:00.000Z',
          }),
        ).rejects.toBeInstanceOf(NotFoundException);
      });

      it("treats membershipId equal to the caller's own as a self-entry, skipping the delegation checks", async () => {
        const membershipsRepo = makeMembershipsRepoFor(
          {
            id: 'm-1',
            role: MembershipRole.ADMIN,
            timesheetModifyTime: 'add_edit',
          },
          null,
        );
        const projectMembershipsRepo = makeProjectMembershipsRepo({
          findOne: jest.fn().mockResolvedValue({ id: 'pm-1', role: 'member' }),
        });
        const service = makeService({
          membershipsRepo,
          projectMembershipsRepo,
        });

        const result = await service.createManual(
          'org-1',
          'user-1',
          'project-1',
          {
            membershipId: 'm-1',
            startedAt: '2026-01-01T09:00:00.000Z',
            endedAt: '2026-01-01T10:00:00.000Z',
          },
        );

        expect(result.membershipId).toBe('m-1');
      });
    });
  });

  describe('update', () => {
    /** The entry itself on the first lookup, then nothing — the overlap
     * guard's own `findOne` must not be answered with the entry under edit,
     * or every update would read as clashing with itself. */
    function findEntryThenNoOverlap(entry: Partial<TimeEntry>) {
      return jest.fn().mockResolvedValueOnce(entry).mockResolvedValue(null);
    }

    const completedEntry = {
      id: 'entry-done',
      membershipId: 'm-other',
      projectId: 'project-1',
      taskId: null,
      startedAt: new Date('2026-01-01T09:00:00Z'),
      endedAt: new Date('2026-01-01T10:00:00Z'),
      source: TimeEntrySource.MANUAL,
      deviceId: null,
    } as TimeEntry;

    function makeAdminMembershipsRepo() {
      return makeMembershipsRepo({
        findOne: jest.fn().mockResolvedValue({
          id: 'm-admin',
          role: MembershipRole.ADMIN,
          timesheetModifyTime: 'add_edit',
        }),
      });
    }

    function makeManagerMembershipsRepo() {
      return makeMembershipsRepo({
        findOne: jest
          .fn()
          .mockResolvedValue({ id: 'm-manager', role: MembershipRole.MANAGER }),
      });
    }

    it("refuses a granted member editing someone else's entry", async () => {
      // `completedEntry` belongs to m-other. The exception lifts the
      // admin-only rule; it never widens whose timesheet you can reach,
      // and a member can see nobody else's.
      const service = makeService({
        timeEntriesRepo: makeTimeEntriesRepo({
          findOne: findEntryThenNoOverlap({ ...completedEntry }),
        }),
        membershipsRepo: makeMembershipsRepo({
          findOne: jest.fn((options: { where: { userId?: string } }) =>
            Promise.resolve(
              options.where.userId
                ? {
                    id: 'm-1',
                    role: MembershipRole.MEMBER,
                    timesheetModifyTime: 'add_edit',
                    teamMemberships: [],
                  }
                : {
                    id: 'm-other',
                    role: MembershipRole.MEMBER,
                    teamMemberships: [],
                  },
            ),
          ),
        }),
      });

      await expect(
        service.update('org-1', 'user-1', 'entry-done', {
          endedAt: '2026-01-01T11:00:00.000Z',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    /** Caller resolved by userId, the entry's owner by id — the scope check
     * looks up both, so one fixed return value won't do. */
    function makeScopedManagerRepo(targetTeamIds: string[]) {
      return makeMembershipsRepo({
        findOne: jest.fn((options: { where: { userId?: string } }) =>
          Promise.resolve(
            options.where.userId
              ? {
                  id: 'm-manager',
                  role: MembershipRole.MANAGER,
                  timesheetModifyTime: 'add_edit',
                  teamMemberships: [{ teamId: 't-1', isManager: true }],
                }
              : {
                  id: 'm-other',
                  role: MembershipRole.MEMBER,
                  teamMemberships: targetTeamIds.map((teamId) => ({ teamId })),
                },
          ),
        ),
      });
    }

    it('lets a granted manager edit an entry of someone on a team they manage', async () => {
      const save = jest.fn((entry: unknown) => Promise.resolve(entry));
      const service = makeService({
        timeEntriesRepo: makeTimeEntriesRepo({
          findOne: findEntryThenNoOverlap({ ...completedEntry }),
          save,
        }),
        membershipsRepo: makeScopedManagerRepo(['t-1']),
      });

      await service.update('org-1', 'manager-1', 'entry-done', {
        endedAt: '2026-01-01T11:00:00.000Z',
      });

      expect(save).toHaveBeenCalled();
    });

    it('keeps the reason an admin gave on the audit row', async () => {
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: findEntryThenNoOverlap({ ...completedEntry }),
      });
      const { auditLogService, record } = makeAuditLogService();
      const service = makeService({
        timeEntriesRepo,
        auditLogService,
        membershipsRepo: makeAdminMembershipsRepo(),
      });

      await service.update('org-1', 'admin-1', 'entry-done', {
        endedAt: '2026-01-01T11:00:00.000Z',
        reason: 'Forgot to stop timer',
      });

      const call = record.mock.calls[0] as [
        unknown,
        { metadata: { reason?: string } },
      ];
      expect(call[1].metadata.reason).toBe('Forgot to stop timer');
    });

    it("lets an admin edit someone else's entry and records an audit diff", async () => {
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: findEntryThenNoOverlap({ ...completedEntry }),
      });
      const { auditLogService, record } = makeAuditLogService();
      const service = makeService({
        timeEntriesRepo,
        auditLogService,
        membershipsRepo: makeAdminMembershipsRepo(),
      });

      const result = await service.update('org-1', 'admin-1', 'entry-done', {
        endedAt: '2026-01-01T11:00:00.000Z',
      });

      expect(result.endedAt).toEqual(new Date('2026-01-01T11:00:00.000Z'));
      expect(record).toHaveBeenCalledTimes(1);
      const call = record.mock.calls[0] as [
        unknown,
        { action: string; metadata: { changed: Record<string, unknown> } },
      ];
      expect(call[1].action).toBe('time_entry.updated');
      expect(call[1].metadata.changed).toHaveProperty('endedAt');
    });

    it("refuses moving someone's entry to a project they can't log time on", async () => {
      const service = makeService({
        timeEntriesRepo: makeTimeEntriesRepo({
          findOne: findEntryThenNoOverlap({ ...completedEntry }),
        }),
        membershipsRepo: makeMembershipsRepo({
          findOne: jest.fn((query: { where: { userId?: string } }) =>
            Promise.resolve(
              query.where.userId
                ? { id: 'm-admin', role: MembershipRole.ADMIN }
                : { id: 'm-other', role: MembershipRole.MEMBER },
            ),
          ),
        }),
        projectMembershipsRepo: makeProjectMembershipsRepo({
          findOne: jest.fn().mockResolvedValue(null),
        }),
      });

      await expect(
        service.update('org-1', 'admin-1', 'entry-done', {
          projectId: 'project-2',
        }),
      ).rejects.toThrow("This member can't log time on that project");
    });

    it('lets an admin edit their own entry', async () => {
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: findEntryThenNoOverlap({
          ...completedEntry,
          membershipId: 'm-admin',
        }),
      });
      const service = makeService({
        timeEntriesRepo,
        membershipsRepo: makeAdminMembershipsRepo(),
      });

      await expect(
        service.update('org-1', 'admin-1', 'entry-done', {
          endedAt: '2026-01-01T11:00:00.000Z',
        }),
      ).resolves.toMatchObject({
        endedAt: new Date('2026-01-01T11:00:00.000Z'),
      });
    });

    it("rejects a manager editing someone else's entry", async () => {
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: findEntryThenNoOverlap({ ...completedEntry }),
      });
      const service = makeService({
        timeEntriesRepo,
        membershipsRepo: makeManagerMembershipsRepo(),
      });

      await expect(
        service.update('org-1', 'manager-1', 'entry-done', {
          endedAt: '2026-01-01T11:00:00.000Z',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('rejects a manager editing their own entry', async () => {
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: jest
          .fn()
          .mockResolvedValue({ ...completedEntry, membershipId: 'm-manager' }),
      });
      const service = makeService({
        timeEntriesRepo,
        membershipsRepo: makeManagerMembershipsRepo(),
      });

      await expect(
        service.update('org-1', 'manager-1', 'entry-done', {
          endedAt: '2026-01-01T11:00:00.000Z',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('rejects a plain member editing even their own entry', async () => {
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: jest
          .fn()
          .mockResolvedValue({ ...completedEntry, membershipId: 'm-1' }),
      });
      const service = makeService({ timeEntriesRepo });

      await expect(
        service.update('org-1', 'user-1', 'entry-done', {
          endedAt: '2026-01-01T11:00:00.000Z',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    // Shortening an entry strands whatever it captured outside the new span;
    // the window checked is the *old* one, since that is where those
    // captures are.
    it('prunes captures stranded by a moved boundary, against the old span', async () => {
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: findEntryThenNoOverlap({ ...completedEntry }),
      });
      const cleanup = makeCaptureCleanup({ appEvents: 3 });
      const { auditLogService, record } = makeAuditLogService();
      const service = makeService({
        timeEntriesRepo,
        auditLogService,
        captureCleanup: cleanup.captureCleanup,
        membershipsRepo: makeAdminMembershipsRepo(),
      });

      await service.update('org-1', 'admin-1', 'entry-done', {
        endedAt: '2026-01-01T09:30:00.000Z',
      });

      expect(cleanup.pruneUncovered).toHaveBeenCalledWith(
        expect.anything(),
        'm-other',
        { from: completedEntry.startedAt, to: completedEntry.endedAt },
      );
      const call = record.mock.calls[0] as [
        unknown,
        { metadata: { prunedCaptures?: Record<string, number> } },
      ];
      expect(call[1].metadata.prunedCaptures).toEqual({
        appEvents: 3,
        urlSessions: 0,
        screenshots: 0,
      });
    });

    it('leaves captures alone when only the project changes', async () => {
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: findEntryThenNoOverlap({ ...completedEntry }),
      });
      const cleanup = makeCaptureCleanup();
      const service = makeService({
        timeEntriesRepo,
        captureCleanup: cleanup.captureCleanup,
        membershipsRepo: makeAdminMembershipsRepo(),
      });

      await service.update('org-1', 'admin-1', 'entry-done', {
        projectId: 'project-2',
      });

      expect(cleanup.pruneUncovered).not.toHaveBeenCalled();
    });

    // Touching endpoints are adjacency, not overlap — that is exactly what
    // `switch` produces, and blocking it would make switched entries
    // uneditable.
    it("rejects times that overlap another of this person's entries", async () => {
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: jest
          .fn()
          .mockResolvedValueOnce({ ...completedEntry })
          .mockResolvedValue({ id: 'other-entry' }),
      });
      const service = makeService({
        timeEntriesRepo,
        membershipsRepo: makeAdminMembershipsRepo(),
      });

      await expect(
        service.update('org-1', 'admin-1', 'entry-done', {
          endedAt: '2026-01-01T10:30:00.000Z',
        }),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('excludes the entry being edited from its own overlap check', async () => {
      const findOne = jest
        .fn()
        .mockResolvedValueOnce({ ...completedEntry })
        .mockResolvedValue(null);
      const service = makeService({
        timeEntriesRepo: makeTimeEntriesRepo({ findOne }),
        membershipsRepo: makeAdminMembershipsRepo(),
      });

      await service.update('org-1', 'admin-1', 'entry-done', {
        endedAt: '2026-01-01T10:30:00.000Z',
      });

      const calls = findOne.mock.calls as unknown[][];
      const overlapQuery = calls[1][0] as { where: { id: unknown }[] };
      expect(overlapQuery.where[0].id).toEqual(Not('entry-done'));
    });

    it('is a no-op (no audit entry) when nothing actually changes', async () => {
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: findEntryThenNoOverlap({ ...completedEntry }),
      });
      const { auditLogService, record } = makeAuditLogService();
      const service = makeService({
        timeEntriesRepo,
        auditLogService,
        membershipsRepo: makeAdminMembershipsRepo(),
      });

      await service.update('org-1', 'admin-1', 'entry-done', {
        startedAt: completedEntry.startedAt.toISOString(),
      });

      expect(record).not.toHaveBeenCalled();
    });

    // Paused isn't accruing, so an end just closes it where it left off —
    // and the open pause span is closed at the same instant, exactly as
    // `stop` does, so the break doesn't become worked time.
    it('lets a paused entry be given an end time, closing its open pause', async () => {
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: findEntryThenNoOverlap({
          ...runningEntry,
          membershipId: 'm-admin',
        }),
      });
      const openPause = {
        id: 'pause-1',
        timeEntryId: 'entry-running',
        pausedAt: new Date('2026-01-01T09:30:00Z'),
        resumedAt: null as Date | null,
      };
      const pausesRepo = makeTimeEntryPausesRepo({
        findOne: jest.fn().mockResolvedValue(openPause),
        save: jest.fn().mockResolvedValue(undefined),
      });
      const service = makeService({
        timeEntriesRepo,
        timeEntryPausesRepo: pausesRepo,
        membershipsRepo: makeAdminMembershipsRepo(),
      });

      const endedAt = new Date(Date.now() - 60_000).toISOString();
      const result = await service.update('org-1', 'admin-1', 'entry-running', {
        endedAt,
      });

      expect(result.endedAt).toEqual(new Date(endedAt));
      expect(openPause.resumedAt).toEqual(new Date(endedAt));
    });

    it('rejects setting an end time on an entry that is still ticking', async () => {
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: findEntryThenNoOverlap({
          ...runningEntry,
          membershipId: 'm-admin',
        }),
      });
      const service = makeService({
        timeEntriesRepo,
        membershipsRepo: makeAdminMembershipsRepo(),
      });

      await expect(
        service.update('org-1', 'admin-1', 'entry-running', {
          endedAt: new Date().toISOString(),
        }),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    // Pausing leaves `endedAt` null, so a paused entry reaches `update`
    // looking exactly like a ticking one — and both may have their Project
    // corrected without stopping first.
    it('lets an unstopped entry be moved to another project', async () => {
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: findEntryThenNoOverlap({
          ...runningEntry,
          membershipId: 'm-admin',
        }),
      });
      const { auditLogService, record } = makeAuditLogService();
      const service = makeService({
        timeEntriesRepo,
        auditLogService,
        membershipsRepo: makeAdminMembershipsRepo(),
      });

      const result = await service.update('org-1', 'admin-1', 'entry-running', {
        projectId: 'project-2',
      });

      expect(result.projectId).toBe('project-2');
      expect(result.endedAt).toBeNull();
      const call = record.mock.calls[0] as [
        unknown,
        { metadata: { changed: Record<string, unknown> } },
      ];
      expect(call[1].metadata.changed).toHaveProperty('projectId');
      expect(call[1].metadata.changed).not.toHaveProperty('endedAt');
    });

    it('rejects a start time in the future on an unstopped entry', async () => {
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: findEntryThenNoOverlap({
          ...runningEntry,
          membershipId: 'm-admin',
        }),
      });
      const service = makeService({
        timeEntriesRepo,
        membershipsRepo: makeAdminMembershipsRepo(),
      });

      await expect(
        service.update('org-1', 'admin-1', 'entry-running', {
          startedAt: new Date(Date.now() + 60_000).toISOString(),
        }),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    describe('start time of a running entry', () => {
      const ownRunning = { ...runningEntry, membershipId: 'm-admin' };

      it('moves the start earlier and keeps the timer running, with an audit row', async () => {
        const timeEntriesRepo = makeTimeEntriesRepo({
          findOne: findEntryThenNoOverlap({ ...ownRunning }),
        });
        const { auditLogService, record } = makeAuditLogService();
        const service = makeService({
          timeEntriesRepo,
          auditLogService,
          membershipsRepo: makeAdminMembershipsRepo(),
        });
        const earlier = '2026-01-01T07:30:00.000Z';

        const result = await service.update(
          'org-1',
          'admin-1',
          'entry-running',
          { startedAt: earlier },
        );

        expect(result.startedAt).toEqual(new Date(earlier));
        expect(result.endedAt).toBeNull();
        const call = record.mock.calls[0] as [
          unknown,
          { action: string; metadata: { changed: Record<string, unknown> } },
        ];
        expect(call[1].action).toBe('time_entry.updated');
        expect(call[1].metadata.changed).toHaveProperty('startedAt');
        expect(call[1].metadata.changed).not.toHaveProperty('endedAt');
      });

      it('checks the new span against other entries up to now', async () => {
        const findOne = findEntryThenNoOverlap({ ...ownRunning });
        const service = makeService({
          timeEntriesRepo: makeTimeEntriesRepo({ findOne }),
          membershipsRepo: makeAdminMembershipsRepo(),
        });
        const before = Date.now();

        await service.update('org-1', 'admin-1', 'entry-running', {
          startedAt: '2026-01-01T07:30:00.000Z',
        });

        const overlapQuery = findOne.mock.calls[1] as [
          {
            where: {
              startedAt: FindOperator<Date>;
              id: FindOperator<string>;
            }[];
          },
        ];
        const [closed] = overlapQuery[0].where;
        expect(closed.id).toEqual(Not('entry-running'));
        // The span runs to "now", since the entry has no end yet.
        expect(closed.startedAt.value.getTime()).toBeGreaterThanOrEqual(before);
      });

      it('refuses a start that overlaps another entry', async () => {
        const timeEntriesRepo = makeTimeEntriesRepo({
          findOne: jest
            .fn()
            .mockResolvedValueOnce({ ...ownRunning })
            .mockResolvedValue({ id: 'entry-earlier' }),
        });
        const service = makeService({
          timeEntriesRepo,
          membershipsRepo: makeAdminMembershipsRepo(),
        });

        await expect(
          service.update('org-1', 'admin-1', 'entry-running', {
            startedAt: '2026-01-01T07:30:00.000Z',
          }),
        ).rejects.toThrow(/overlap/);
      });

      // The entries it runs into are finished, but this one is running: a
      // merge can't be offered, since merging needs an end on every piece.
      it('never offers a merge when moving a running start over another entry', async () => {
        const finished = {
          id: 'entry-earlier',
          startedAt: new Date('2026-01-01T07:00:00Z'),
          endedAt: new Date('2026-01-01T08:00:00Z'),
        };
        const timeEntriesRepo = makeTimeEntriesRepo({
          findOne: jest
            .fn()
            .mockResolvedValueOnce({ ...ownRunning })
            .mockResolvedValue(finished),
          find: jest.fn().mockResolvedValue([finished]),
        });
        const service = makeService({
          timeEntriesRepo,
          membershipsRepo: makeAdminMembershipsRepo(),
        });

        const error = (await service
          .update('org-1', 'admin-1', 'entry-running', {
            startedAt: '2026-01-01T07:30:00.000Z',
          })
          .catch((caught: unknown) => caught)) as ConflictException;

        expect(error).toBeInstanceOf(ConflictException);
        expect(error.getResponse()).toMatchObject({
          canMerge: false,
          overlaps: [{ id: 'entry-earlier' }],
        });
      });

      it('refuses a start later than the first pause', async () => {
        const timeEntryPausesRepo = makeTimeEntryPausesRepo({
          findOne: jest.fn().mockResolvedValue({
            id: 'pause-1',
            timeEntryId: 'entry-running',
            pausedAt: new Date('2026-01-01T10:00:00Z'),
            resumedAt: new Date('2026-01-01T10:15:00Z'),
          }),
        });
        const service = makeService({
          timeEntriesRepo: makeTimeEntriesRepo({
            findOne: findEntryThenNoOverlap({ ...ownRunning }),
          }),
          timeEntryPausesRepo,
          membershipsRepo: makeAdminMembershipsRepo(),
        });

        await expect(
          service.update('org-1', 'admin-1', 'entry-running', {
            startedAt: '2026-01-01T10:30:00.000Z',
          }),
        ).rejects.toThrow(
          'Start time must be before this timer was first paused.',
        );
      });

      it('skips the start checks when only the project changes', async () => {
        const findOne = findEntryThenNoOverlap({ ...ownRunning });
        const service = makeService({
          timeEntriesRepo: makeTimeEntriesRepo({ findOne }),
          membershipsRepo: makeAdminMembershipsRepo(),
        });

        await service.update('org-1', 'admin-1', 'entry-running', {
          projectId: 'project-2',
          startedAt: ownRunning.startedAt.toISOString(),
        });

        // Only the entry lookup itself: no overlap query.
        expect(findOne).toHaveBeenCalledTimes(1);
      });
    });

    it('throws when the entry does not exist', async () => {
      const service = makeService({
        membershipsRepo: makeAdminMembershipsRepo(),
      });

      await expect(
        service.update('org-1', 'admin-1', 'nope', {
          endedAt: '2026-01-01T11:00:00.000Z',
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('clears the task when the project changes without an explicit new task', async () => {
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: findEntryThenNoOverlap({
          ...completedEntry,
          taskId: 'task-1',
        }),
      });
      const projectsRepo = makeProjectsRepo({
        findOne: jest
          .fn()
          .mockResolvedValue({ ...baseProject, id: 'project-2' }),
      });
      const service = makeService({
        timeEntriesRepo,
        projectsRepo,
        membershipsRepo: makeAdminMembershipsRepo(),
      });

      const result = await service.update('org-1', 'admin-1', 'entry-done', {
        projectId: 'project-2',
      });

      expect(result.projectId).toBe('project-2');
      expect(result.taskId).toBeNull();
    });

    it('rejects changing to an archived project', async () => {
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: findEntryThenNoOverlap({ ...completedEntry }),
      });
      const projectsRepo = makeProjectsRepo({
        findOne: jest.fn().mockResolvedValue({
          ...baseProject,
          id: 'project-2',
          archivedAt: new Date(),
        }),
      });
      const service = makeService({
        timeEntriesRepo,
        projectsRepo,
        membershipsRepo: makeAdminMembershipsRepo(),
      });

      await expect(
        service.update('org-1', 'admin-1', 'entry-done', {
          projectId: 'project-2',
        }),
      ).rejects.toBeInstanceOf(ConflictException);
    });
  });

  describe('split', () => {
    const completedEntry = {
      id: 'entry-done',
      membershipId: 'm-other',
      projectId: 'project-1',
      taskId: 'task-9',
      startedAt: new Date('2026-01-01T09:00:00Z'),
      endedAt: new Date('2026-01-01T11:00:00Z'),
      source: TimeEntrySource.AGENT,
      deviceId: 'device-1',
    } as TimeEntry;

    function makeAdminMembershipsRepo() {
      return makeMembershipsRepo({
        findOne: jest.fn().mockResolvedValue({
          id: 'm-admin',
          role: MembershipRole.ADMIN,
          timesheetModifyTime: 'add_edit',
        }),
      });
    }

    function makeSplitService(overrides: { entry?: Partial<TimeEntry> } = {}) {
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: jest
          .fn()
          .mockResolvedValue({ ...completedEntry, ...overrides.entry }),
      });
      const dataSourceParts = makeDataSource();
      const auditParts = makeAuditLogService();
      const service = makeService({
        timeEntriesRepo,
        dataSource: dataSourceParts.dataSource,
        auditLogService: auditParts.auditLogService,
        membershipsRepo: makeAdminMembershipsRepo(),
      });
      return { service, ...dataSourceParts, ...auditParts };
    }

    // The tapped stop now ends the second half; the start stays put.
    it('hands the stop location to the second half (ADR-0042)', async () => {
      const { service, manager, managerSave } = makeSplitService({
        entry: {
          startLatitude: 1,
          startLongitude: 2,
          startAccuracyMeters: 3,
          startJobSiteName: 'Office',
          stopLatitude: 4,
          stopLongitude: 5,
          stopAccuracyMeters: 6,
          stopJobSiteName: 'Yard',
        },
      });

      await service.split('org-1', 'admin-1', 'entry-done', {
        at: '2026-01-01T10:00:00.000Z',
      });

      const [, secondHalf] = (manager.create as jest.Mock).mock.calls[0] as [
        unknown,
        Partial<TimeEntry>,
      ];
      expect(secondHalf).toMatchObject({
        stopLatitude: 4,
        stopJobSiteName: 'Yard',
      });
      expect(secondHalf).not.toHaveProperty('startLatitude');
      const firstHalf = (managerSave.mock.calls as unknown[][])
        .map((call) => call[0] as Partial<TimeEntry>)
        .find((saved) => saved.id === 'entry-done');
      expect(firstHalf).toMatchObject({
        startJobSiteName: 'Office',
        stopLatitude: null,
        stopJobSiteName: null,
      });
    });

    it('shortens the original to the split point and opens a second half', async () => {
      const { service } = makeSplitService();

      const result = await service.split('org-1', 'admin-1', 'entry-done', {
        at: '2026-01-01T10:00:00.000Z',
      });

      expect(result.first.endedAt).toEqual(new Date('2026-01-01T10:00:00Z'));
      expect(result.second.startedAt).toEqual(new Date('2026-01-01T10:00:00Z'));
      expect(result.second.endedAt).toEqual(new Date('2026-01-01T11:00:00Z'));
    });

    // The second half is the same work by the same person — inheriting the
    // source keeps a tracked span from turning into a "manual" one just
    // because someone cut it.
    it('carries project, task, source and device onto the second half', async () => {
      const { service, manager } = makeSplitService();

      await service.split('org-1', 'admin-1', 'entry-done', {
        at: '2026-01-01T10:00:00.000Z',
      });

      const createCalls = (manager.create as jest.Mock).mock
        .calls as unknown[][];
      const created = createCalls[0][1] as Partial<TimeEntry>;
      expect(created).toMatchObject({
        membershipId: 'm-other',
        projectId: 'project-1',
        taskId: 'task-9',
        source: TimeEntrySource.AGENT,
        deviceId: 'device-1',
      });
    });

    // Cutting an entry must not clear what the timesheet says about how
    // late its time reached the server.
    it('carries the reported-late tag onto the second half', async () => {
      const { service, manager } = makeSplitService({
        entry: { reportedLateSeconds: 3 * 60 * 60 },
      });

      await service.split('org-1', 'admin-1', 'entry-done', {
        at: '2026-01-01T10:00:00.000Z',
      });

      const createCalls = (manager.create as jest.Mock).mock
        .calls as unknown[][];
      expect(createCalls[0][1]).toMatchObject({
        reportedLateSeconds: 3 * 60 * 60,
      });
    });

    it('records a time_entry.split audit row naming both halves', async () => {
      const { service, record } = makeSplitService();

      await service.split('org-1', 'admin-1', 'entry-done', {
        at: '2026-01-01T10:00:00.000Z',
      });

      const call = record.mock.calls[0] as [
        unknown,
        { action: string; metadata: Record<string, unknown> },
      ];
      expect(call[1].action).toBe('time_entry.split');
      expect(call[1].metadata).toMatchObject({
        timeEntryId: 'entry-done',
        at: new Date('2026-01-01T10:00:00Z'),
        originalEndedAt: new Date('2026-01-01T11:00:00Z'),
      });
      expect(call[1].metadata.newTimeEntryId).toBeDefined();
    });

    it('rejects a split point on the boundary', async () => {
      const { service } = makeSplitService();

      await expect(
        service.split('org-1', 'admin-1', 'entry-done', {
          at: '2026-01-01T09:00:00.000Z',
        }),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('rejects a split point outside the entry', async () => {
      const { service } = makeSplitService();

      await expect(
        service.split('org-1', 'admin-1', 'entry-done', {
          at: '2026-01-01T12:00:00.000Z',
        }),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('rejects splitting an entry that has not stopped', async () => {
      const { service } = makeSplitService({ entry: { endedAt: null } });

      await expect(
        service.split('org-1', 'admin-1', 'entry-done', {
          at: '2026-01-01T10:00:00.000Z',
        }),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('rejects a non-admin', async () => {
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: jest.fn().mockResolvedValue({ ...completedEntry }),
      });
      const service = makeService({ timeEntriesRepo });

      await expect(
        service.split('org-1', 'user-1', 'entry-done', {
          at: '2026-01-01T10:00:00.000Z',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    describe('pause spans', () => {
      it('moves a pause that falls wholly after the cut to the second half', async () => {
        const { service, find, manager } = makeSplitService();
        find.mockResolvedValue([
          {
            id: 'pause-1',
            organisationId: 'org-1',
            timeEntryId: 'entry-done',
            pausedAt: new Date('2026-01-01T10:30:00Z'),
            resumedAt: new Date('2026-01-01T10:45:00Z'),
          },
        ]);

        await service.split('org-1', 'admin-1', 'entry-done', {
          at: '2026-01-01T10:00:00.000Z',
        });

        const saveCalls = (manager.save as jest.Mock).mock.calls as unknown[][];
        const moved = saveCalls
          .map((call) => call[0] as { id?: string; timeEntryId?: string })
          .find((saved) => saved.id === 'pause-1');
        expect(moved?.timeEntryId).toBe('entry-2');
      });

      it('leaves a pause that falls wholly before the cut alone', async () => {
        const { service, find, manager } = makeSplitService();
        find.mockResolvedValue([
          {
            id: 'pause-1',
            organisationId: 'org-1',
            timeEntryId: 'entry-done',
            pausedAt: new Date('2026-01-01T09:10:00Z'),
            resumedAt: new Date('2026-01-01T09:20:00Z'),
          },
        ]);

        await service.split('org-1', 'admin-1', 'entry-done', {
          at: '2026-01-01T10:00:00.000Z',
        });

        const saveCalls = (manager.save as jest.Mock).mock.calls as unknown[][];
        const touched = saveCalls
          .map((call) => call[0] as { id?: string })
          .filter((saved) => saved.id === 'pause-1');
        expect(touched).toHaveLength(0);
      });

      // Otherwise one half would report paused time covering minutes it no
      // longer spans, and its duration would come out short.
      it('divides a pause that straddles the cut', async () => {
        const { service, find, manager } = makeSplitService();
        find.mockResolvedValue([
          {
            id: 'pause-1',
            organisationId: 'org-1',
            timeEntryId: 'entry-done',
            pausedAt: new Date('2026-01-01T09:50:00Z'),
            resumedAt: new Date('2026-01-01T10:20:00Z'),
          },
        ]);

        await service.split('org-1', 'admin-1', 'entry-done', {
          at: '2026-01-01T10:00:00.000Z',
        });

        const saveCalls = (manager.save as jest.Mock).mock.calls as unknown[][];
        const original = saveCalls
          .map((call) => call[0] as { id?: string; resumedAt?: Date })
          .find((saved) => saved.id === 'pause-1');
        expect(original?.resumedAt).toEqual(new Date('2026-01-01T10:00:00Z'));

        const createCalls = (manager.create as jest.Mock).mock
          .calls as unknown[][];
        const createdPause = createCalls
          .map((call) => call[1] as { pausedAt?: Date; resumedAt?: Date })
          .find(
            (created) =>
              created.pausedAt?.getTime() ===
              Date.parse('2026-01-01T10:00:00Z'),
          );
        expect(createdPause?.resumedAt).toEqual(
          new Date('2026-01-01T10:20:00Z'),
        );
      });
    });
  });

  describe('remove', () => {
    const completedEntry = {
      id: 'entry-done',
      membershipId: 'm-other',
      projectId: 'project-1',
      taskId: 'task-9',
      startedAt: new Date('2026-01-01T09:00:00Z'),
      endedAt: new Date('2026-01-01T10:00:00Z'),
      source: TimeEntrySource.MANUAL,
      deviceId: null,
    } as TimeEntry;

    function makeAdminMembershipsRepo() {
      return makeMembershipsRepo({
        findOne: jest.fn().mockResolvedValue({
          id: 'm-admin',
          role: MembershipRole.ADMIN,
          timesheetModifyTime: 'add_edit',
        }),
      });
    }

    it("lets an admin delete someone else's entry", async () => {
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: jest.fn().mockResolvedValue({ ...completedEntry }),
      });
      const { dataSource, remove } = makeDataSource();
      const service = makeService({
        timeEntriesRepo,
        dataSource,
        membershipsRepo: makeAdminMembershipsRepo(),
      });

      await service.remove('org-1', 'admin-1', 'entry-done');

      expect(remove).toHaveBeenCalledWith(TimeEntry, { id: 'entry-done' });
    });

    it('lets an admin delete their own entry', async () => {
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: jest
          .fn()
          .mockResolvedValue({ ...completedEntry, membershipId: 'm-admin' }),
      });
      const { dataSource, remove } = makeDataSource();
      const service = makeService({
        timeEntriesRepo,
        dataSource,
        membershipsRepo: makeAdminMembershipsRepo(),
      });

      await service.remove('org-1', 'admin-1', 'entry-done');

      expect(remove).toHaveBeenCalledTimes(1);
    });

    // The row is gone after this, so the audit metadata is the only
    // surviving record of what was deleted — it has to be the whole entry,
    // not just its id.
    it('records a time_entry.deleted audit row snapshotting the whole entry', async () => {
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: jest.fn().mockResolvedValue({ ...completedEntry }),
      });
      const { auditLogService, record } = makeAuditLogService();
      const service = makeService({
        timeEntriesRepo,
        auditLogService,
        membershipsRepo: makeAdminMembershipsRepo(),
      });

      await service.remove('org-1', 'admin-1', 'entry-done');

      expect(record).toHaveBeenCalledTimes(1);
      const call = record.mock.calls[0] as [
        unknown,
        {
          action: string;
          actorUserId: string;
          metadata: Record<string, unknown>;
        },
      ];
      expect(call[1].action).toBe('time_entry.deleted');
      expect(call[1].actorUserId).toBe('admin-1');
      expect(call[1].metadata).toEqual({
        timeEntryId: 'entry-done',
        membershipId: 'm-other',
        projectId: 'project-1',
        taskId: 'task-9',
        startedAt: completedEntry.startedAt,
        endedAt: completedEntry.endedAt,
        source: TimeEntrySource.MANUAL,
        deviceId: null,
        prunedCaptures: { appEvents: 0, urlSessions: 0, screenshots: 0 },
      });
    });

    it('deletes and audits inside one transaction', async () => {
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: jest.fn().mockResolvedValue({ ...completedEntry }),
      });
      const { dataSource, transaction } = makeDataSource();
      const service = makeService({
        timeEntriesRepo,
        dataSource,
        membershipsRepo: makeAdminMembershipsRepo(),
      });

      await service.remove('org-1', 'admin-1', 'entry-done');

      expect(transaction).toHaveBeenCalledTimes(1);
    });

    it("rejects a manager deleting someone else's entry — deleting is not scoped by role, only by ownership", async () => {
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: jest.fn().mockResolvedValue({ ...completedEntry }),
      });
      const service = makeService({
        timeEntriesRepo,
        membershipsRepo: makeMembershipsRepo({
          findOne: jest.fn().mockResolvedValue({
            id: 'm-manager',
            role: MembershipRole.MANAGER,
          }),
        }),
      });

      await expect(
        service.remove('org-1', 'manager-1', 'entry-done'),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    // Deleting is deliberately wider than editing: withdrawing your own
    // mistimed entry isn't the same power as rewriting recorded hours, and
    // the audit row keeps the act on record either way.
    it('lets a plain member delete their own entry', async () => {
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: jest
          .fn()
          .mockResolvedValue({ ...completedEntry, membershipId: 'm-1' }),
      });
      const { dataSource, remove } = makeDataSource();
      const service = makeService({ timeEntriesRepo, dataSource });

      await service.remove('org-1', 'user-1', 'entry-done');

      expect(remove).toHaveBeenCalledWith(TimeEntry, { id: 'entry-done' });
    });

    // A plain member can only ever *list* their own timesheet, but that's a
    // read rule — without this the endpoint would take any id from anyone.
    it("rejects a plain member deleting someone else's entry", async () => {
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: jest.fn().mockResolvedValue({ ...completedEntry }),
      });
      const service = makeService({ timeEntriesRepo });

      await expect(
        service.remove('org-1', 'user-1', 'entry-done'),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    // Hard delete frees the one-running-timer slot along with the row, so
    // there's nothing to protect against here — a bogus running or paused
    // entry can simply go.
    it('deletes a still-running entry', async () => {
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: jest
          .fn()
          .mockResolvedValue({ ...completedEntry, endedAt: null }),
      });
      const { dataSource, remove } = makeDataSource();
      const service = makeService({
        timeEntriesRepo,
        dataSource,
        membershipsRepo: makeAdminMembershipsRepo(),
      });

      await service.remove('org-1', 'admin-1', 'entry-done');

      expect(remove).toHaveBeenCalledWith(TimeEntry, { id: 'entry-done' });
    });

    it('404s on an unknown entry', async () => {
      const service = makeService({
        membershipsRepo: makeAdminMembershipsRepo(),
      });

      await expect(
        service.remove('org-1', 'admin-1', 'nope'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    // Capture only runs because a timer is running, so activity recorded
    // for an entry that turned out to be wrong is wrong too.
    it('prunes the captures the deleted entry used to cover', async () => {
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: jest.fn().mockResolvedValue({ ...completedEntry }),
      });
      const cleanup = makeCaptureCleanup({
        appEvents: 12,
        screenshots: 2,
        storageKeys: ['shots/a.jpg', 'shots/b.jpg'],
      });
      const { auditLogService, record } = makeAuditLogService();
      const service = makeService({
        timeEntriesRepo,
        auditLogService,
        captureCleanup: cleanup.captureCleanup,
        membershipsRepo: makeAdminMembershipsRepo(),
      });

      await service.remove('org-1', 'admin-1', 'entry-done');

      expect(cleanup.pruneUncovered).toHaveBeenCalledWith(
        expect.anything(),
        'm-other',
        { from: completedEntry.startedAt, to: completedEntry.endedAt },
      );
      const call = record.mock.calls[0] as [
        unknown,
        { metadata: { prunedCaptures: Record<string, number> } },
      ];
      expect(call[1].metadata.prunedCaptures).toEqual({
        appEvents: 12,
        urlSessions: 0,
        screenshots: 2,
      });
    });

    // Object storage can't roll back, so the objects go only once the rows
    // are safely committed.
    it('deletes screenshot objects after the transaction, never inside it', async () => {
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: jest.fn().mockResolvedValue({ ...completedEntry }),
      });
      const cleanup = makeCaptureCleanup({ storageKeys: ['shots/a.jpg'] });
      const service = makeService({
        timeEntriesRepo,
        captureCleanup: cleanup.captureCleanup,
        membershipsRepo: makeAdminMembershipsRepo(),
      });

      await service.remove('org-1', 'admin-1', 'entry-done');

      expect(cleanup.deleteStoredObjects).toHaveBeenCalledWith(['shots/a.jpg']);
      expect(
        cleanup.deleteStoredObjects.mock.invocationCallOrder[0],
      ).toBeGreaterThan(cleanup.pruneUncovered.mock.invocationCallOrder[0]);
    });

    it('keeps the deletion reason on the audit row when one is given', async () => {
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: jest.fn().mockResolvedValue({ ...completedEntry }),
      });
      const { auditLogService, record } = makeAuditLogService();
      const service = makeService({
        timeEntriesRepo,
        auditLogService,
        membershipsRepo: makeAdminMembershipsRepo(),
      });

      await service.remove('org-1', 'admin-1', 'entry-done', {
        reason: 'Forgot to stop timer',
      });

      const call = record.mock.calls[0] as [
        unknown,
        { metadata: { reason?: string } },
      ];
      expect(call[1].metadata.reason).toBe('Forgot to stop timer');
    });

    // Batch delete removes many at once with nowhere to ask per entry, so
    // the field has to stay absent rather than be recorded empty.
    it('omits the reason entirely when none is given', async () => {
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: jest.fn().mockResolvedValue({ ...completedEntry }),
      });
      const { auditLogService, record } = makeAuditLogService();
      const service = makeService({
        timeEntriesRepo,
        auditLogService,
        membershipsRepo: makeAdminMembershipsRepo(),
      });

      await service.remove('org-1', 'admin-1', 'entry-done');

      const call = record.mock.calls[0] as [
        unknown,
        { metadata: Record<string, unknown> },
      ];
      expect(call[1].metadata).not.toHaveProperty('reason');
    });
  });

  describe('switchTo', () => {
    it('stops the running entry and starts a new one in the same transaction', async () => {
      const { dataSource, manager } = makeDataSource();
      (manager.findOne as jest.Mock).mockResolvedValue({ ...runningEntry });
      const { auditLogService, record } = makeAuditLogService();
      const service = makeService({ dataSource, auditLogService });

      const result = await service.switchTo(
        'org-1',
        'user-1',
        'project-1',
        undefined,
        TimeEntrySource.WEB,
        null,
      );

      expect(result.endedAt).toBeNull();
      expect(record).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: 'time_entry.stopped' }),
      );
      expect(record).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: 'time_entry.started' }),
      );
    });

    it('just starts a new timer when nothing was running', async () => {
      const { dataSource } = makeDataSource();
      const { auditLogService, record } = makeAuditLogService();
      const service = makeService({ dataSource, auditLogService });

      await service.switchTo(
        'org-1',
        'user-1',
        'project-1',
        undefined,
        TimeEntrySource.WEB,
        null,
      );

      expect(record).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: 'time_entry.stopped' }),
      );
    });
  });

  describe('pause', () => {
    it('records why the Device paused it, as a stop does', async () => {
      const save = jest.fn((entry: unknown) => Promise.resolve(entry));
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: jest.fn().mockResolvedValue({ ...runningEntry }),
        save,
      });
      const service = makeService({ timeEntriesRepo });

      await service.pause('org-1', 'user-1', 'device-1', {
        stopReason: 'shutdown',
      });

      expect(save).toHaveBeenCalledWith(
        expect.objectContaining({ stopReason: 'shutdown' }),
      );
    });

    // A Time entry is one unbroken span now: pausing ends it, and pressing
    // play starts another. The hole-in-an-entry model made Duration
    // disagree with the Start-End shown beside it.
    it('ends the running entry, recording itself as a pause', async () => {
      const save = jest.fn((entry: unknown) => Promise.resolve(entry));
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: jest.fn().mockResolvedValue({ ...runningEntry }),
        save,
      });
      const { auditLogService, record } = makeAuditLogService();
      const service = makeService({ timeEntriesRepo, auditLogService });

      const result = await service.pause('org-1', 'user-1', null);

      expect(result.endedAt).not.toBeNull();
      expect(record).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: 'time_entry.paused' }),
      );
    });

    it('writes no pause span at all', async () => {
      const save = jest.fn().mockResolvedValue(undefined);
      const service = makeService({
        timeEntriesRepo: makeTimeEntriesRepo({
          findOne: jest.fn().mockResolvedValue({ ...runningEntry }),
        }),
        timeEntryPausesRepo: makeTimeEntryPausesRepo({ save }),
      });

      await service.pause('org-1', 'user-1', null);

      expect(save).not.toHaveBeenCalled();
    });

    it('throws when nothing is running on this device', async () => {
      const service = makeService();

      await expect(
        service.pause('org-1', 'user-1', null),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('resume', () => {
    // Nothing to resume any more, so this starts a fresh entry on whatever
    // the device last tracked — kept so an agent that has not updated, and
    // still calls pause then resume, keeps working.
    it('starts a new entry on the last project tracked', async () => {
      const findOne = jest
        .fn()
        // No running entry…
        .mockResolvedValueOnce(null)
        // …so it falls back to the most recently stopped one.
        .mockResolvedValueOnce({
          ...runningEntry,
          projectId: 'project-1',
          endedAt: new Date('2026-01-01T10:00:00.000Z'),
        })
        .mockResolvedValue(null);
      const service = makeService({
        timeEntriesRepo: makeTimeEntriesRepo({
          findOne,
          find: jest.fn().mockResolvedValue([]),
        }),
      });

      const result = await service.resume('org-1', 'user-1', null);

      expect(result.projectId).toBe('project-1');
      expect(result.endedAt).toBeNull();
    });

    it('answers with the running entry when one already is', async () => {
      const service = makeService({
        timeEntriesRepo: makeTimeEntriesRepo({
          findOne: jest.fn().mockResolvedValue({ ...runningEntry }),
        }),
      });

      const result = await service.resume('org-1', 'user-1', null);

      expect(result.id).toBe('entry-running');
    });

    it('throws when the device has never tracked anything', async () => {
      const service = makeService({
        timeEntriesRepo: makeTimeEntriesRepo({
          findOne: jest.fn().mockResolvedValue(null),
        }),
      });

      await expect(
        service.resume('org-1', 'user-1', null),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('current', () => {
    it('returns null and the server clock when nothing is running', async () => {
      const service = makeService();

      const result = await service.current('org-1', 'user-1', null);

      expect(result.entry).toBeNull();
      expect(result.now).toBeInstanceOf(Date);
    });

    it('returns the running entry when one exists', async () => {
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: jest.fn().mockResolvedValue(runningEntry),
      });
      const service = makeService({ timeEntriesRepo });

      const result = await service.current('org-1', 'user-1', null);

      expect(result.entry?.id).toBe('entry-running');
    });
  });

  describe('list', () => {
    it('says where a phone was at the start and stop, or null (ADR-0042)', async () => {
      const entry = {
        id: 'entry-phone',
        membershipId: 'm-1',
        projectId: null,
        taskId: null,
        startedAt: new Date('2026-01-01T09:00:00Z'),
        endedAt: new Date('2026-01-01T10:00:00Z'),
        source: TimeEntrySource.AGENT,
        deviceId: 'device-1',
        startLatitude: -18.9,
        startLongitude: 47.5,
        startAccuracyMeters: 12,
        startJobSiteName: 'Office',
        stopLatitude: null,
        stopLongitude: null,
        stopAccuracyMeters: null,
        stopJobSiteName: null,
      } as unknown as TimeEntry;
      const service = makeService({
        timeEntriesRepo: makeTimeEntriesRepo({
          find: jest.fn().mockResolvedValue([entry]),
        }),
      });

      const [listed] = await service.list('org-1', 'user-1');

      expect(listed.startLocation).toEqual({
        latitude: -18.9,
        longitude: 47.5,
        accuracyMeters: 12,
        jobSiteName: 'Office',
      });
      expect(listed.stopLocation).toBeNull();
    });

    /**
     * A web timer Hi Day stopped because its page stopped checking in says
     * so, so the person can see why it ended — in the page's words, not a
     * Device's.
     */
    it('says which web entries Hi Day stopped after losing contact', async () => {
      const ended = {
        membershipId: 'm-1',
        projectId: null,
        taskId: null,
        startedAt: new Date('2026-01-01T09:00:00Z'),
        endedAt: new Date('2026-01-01T10:00:00Z'),
        closedAsAbandoned: true,
      };
      const entries = [
        {
          ...ended,
          id: 'web-cut',
          source: TimeEntrySource.WEB,
          deviceId: null,
        },
        {
          ...ended,
          id: 'web-stopped',
          source: TimeEntrySource.WEB,
          deviceId: null,
          closedAsAbandoned: false,
        },
        {
          ...ended,
          id: 'desktop-cut',
          source: TimeEntrySource.AGENT,
          deviceId: 'device-1',
        },
      ] as unknown as TimeEntry[];
      const service = makeService({
        timeEntriesRepo: makeTimeEntriesRepo({
          find: jest.fn().mockResolvedValue(entries),
        }),
      });

      const listed = await service.list('org-1', 'user-1');

      expect(
        Object.fromEntries(listed.map((item) => [item.id, item.stopReason])),
      ).toEqual({
        'web-cut': 'page_no_contact',
        'web-stopped': null,
        'desktop-cut': 'no_contact',
      });
    });

    it('resolves project/task names and computes duration for a completed entry', async () => {
      const completedEntry = {
        id: 'entry-done',
        membershipId: 'm-1',
        projectId: 'project-1',
        taskId: 'task-1',
        startedAt: new Date('2026-01-01T09:00:00Z'),
        endedAt: new Date('2026-01-01T09:30:15Z'),
        source: TimeEntrySource.WEB,
        deviceId: null,
        project: { name: 'Website', colour: 'blue' },
        task: { name: 'Design homepage' },
      } as unknown as TimeEntry;
      const timeEntriesRepo = makeTimeEntriesRepo({
        find: jest.fn().mockResolvedValue([completedEntry]),
      });
      const service = makeService({ timeEntriesRepo });

      const result = await service.list('org-1', 'user-1');

      expect(result).toEqual([
        expect.objectContaining({
          id: 'entry-done',
          projectName: 'Website',
          projectColour: 'blue',
          taskName: 'Design homepage',
          durationSeconds: 1815,
        }),
      ]);
    });

    it('subtracts closed pause spans from durationSeconds', async () => {
      const completedEntry = {
        id: 'entry-done',
        membershipId: 'm-1',
        projectId: 'project-1',
        taskId: 'task-1',
        startedAt: new Date('2026-01-01T09:00:00Z'),
        endedAt: new Date('2026-01-01T09:30:00Z'),
        source: TimeEntrySource.WEB,
        deviceId: null,
        project: { name: 'Website', colour: 'blue' },
        task: { name: 'Design homepage' },
      } as unknown as TimeEntry;
      const timeEntriesRepo = makeTimeEntriesRepo({
        find: jest.fn().mockResolvedValue([completedEntry]),
      });
      const timeEntryPausesRepo = makeTimeEntryPausesRepo({
        find: jest.fn().mockResolvedValue([
          {
            id: 'pause-1',
            timeEntryId: 'entry-done',
            pausedAt: new Date('2026-01-01T09:10:00Z'),
            resumedAt: new Date('2026-01-01T09:15:00Z'),
          } as TimeEntryPause,
        ]),
      });
      const service = makeService({ timeEntriesRepo, timeEntryPausesRepo });

      const result = await service.list('org-1', 'user-1');

      // 30 minutes total, minus a 5 minute pause span = 25 minutes.
      expect(result[0].durationSeconds).toBe(25 * 60);
    });

    it('exposes every pause span (closed and open) on the list item, oldest first', async () => {
      const completedEntry = {
        id: 'entry-done',
        membershipId: 'm-1',
        projectId: 'project-1',
        taskId: 'task-1',
        startedAt: new Date('2026-01-01T09:00:00Z'),
        endedAt: new Date('2026-01-01T12:00:00Z'),
        source: TimeEntrySource.WEB,
        deviceId: null,
        project: { name: 'Website', colour: 'blue' },
        task: { name: 'Design homepage' },
      } as unknown as TimeEntry;
      const timeEntriesRepo = makeTimeEntriesRepo({
        find: jest.fn().mockResolvedValue([completedEntry]),
      });
      const timeEntryPausesRepo = makeTimeEntryPausesRepo({
        find: jest.fn().mockResolvedValue([
          {
            id: 'pause-2',
            timeEntryId: 'entry-done',
            pausedAt: new Date('2026-01-01T11:00:00Z'),
            resumedAt: new Date('2026-01-01T11:10:00Z'),
          } as TimeEntryPause,
          {
            id: 'pause-1',
            timeEntryId: 'entry-done',
            pausedAt: new Date('2026-01-01T09:10:00Z'),
            resumedAt: new Date('2026-01-01T09:15:00Z'),
          } as TimeEntryPause,
        ]),
      });
      const service = makeService({ timeEntriesRepo, timeEntryPausesRepo });

      const result = await service.list('org-1', 'user-1');

      expect(result[0].pauses).toEqual([
        {
          pausedAt: new Date('2026-01-01T09:10:00Z'),
          resumedAt: new Date('2026-01-01T09:15:00Z'),
        },
        {
          pausedAt: new Date('2026-01-01T11:00:00Z'),
          resumedAt: new Date('2026-01-01T11:10:00Z'),
        },
      ]);
    });

    it('returns an empty pauses array for an entry that was never paused', async () => {
      const completedEntry = {
        id: 'entry-done',
        membershipId: 'm-1',
        projectId: 'project-1',
        taskId: 'task-1',
        startedAt: new Date('2026-01-01T09:00:00Z'),
        endedAt: new Date('2026-01-01T09:30:00Z'),
        source: TimeEntrySource.WEB,
        deviceId: null,
        project: { name: 'Website', colour: 'blue' },
        task: { name: 'Design homepage' },
      } as unknown as TimeEntry;
      const timeEntriesRepo = makeTimeEntriesRepo({
        find: jest.fn().mockResolvedValue([completedEntry]),
      });
      const service = makeService({ timeEntriesRepo });

      const result = await service.list('org-1', 'user-1');

      expect(result[0].pauses).toEqual([]);
    });

    it('leaves durationSeconds null for a still-running entry', async () => {
      const runningWithRelations = {
        ...runningEntry,
        project: { name: 'Website', colour: 'blue' },
        task: null,
      } as unknown as TimeEntry;
      const timeEntriesRepo = makeTimeEntriesRepo({
        find: jest.fn().mockResolvedValue([runningWithRelations]),
      });
      const service = makeService({ timeEntriesRepo });

      const result = await service.list('org-1', 'user-1');

      expect(result[0].durationSeconds).toBeNull();
      expect(result[0].taskName).toBeNull();
    });

    it('rejects a caller with no active organisation membership', async () => {
      const membershipsRepo = makeMembershipsRepo({
        findOne: jest.fn().mockResolvedValue(null),
      });
      const service = makeService({ membershipsRepo });

      await expect(service.list('org-1', 'user-1')).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    it('filters by startedAt between from and to when both are given', async () => {
      const find = jest.fn().mockResolvedValue([]);
      const timeEntriesRepo = makeTimeEntriesRepo({ find });
      const service = makeService({ timeEntriesRepo });
      const from = new Date('2026-01-01T00:00:00.000Z');
      const to = new Date('2026-01-01T23:59:59.999Z');

      await service.list('org-1', 'user-1', undefined, from, to);

      const call = find.mock.calls[0] as [{ where: { startedAt: unknown } }];
      expect(call[0].where.startedAt).toEqual(Between(from, to));
    });

    it('applies no date filter when neither from nor to is given', async () => {
      const find = jest.fn().mockResolvedValue([]);
      const timeEntriesRepo = makeTimeEntriesRepo({ find });
      const service = makeService({ timeEntriesRepo });

      await service.list('org-1', 'user-1');

      const call = find.mock.calls[0] as [{ where: Record<string, unknown> }];
      expect(call[0].where).not.toHaveProperty('startedAt');
    });

    describe('paging', () => {
      // `count` entries one minute apart, newest first, as the query orders
      // them.
      function rows(count: number, offset = 0): TimeEntry[] {
        return Array.from({ length: count }, (_, i) => {
          const n = offset + i;
          return {
            id: `entry-${String(n).padStart(4, '0')}`,
            membershipId: 'm-1',
            projectId: null,
            taskId: null,
            startedAt: new Date(Date.UTC(2026, 0, 31, 0, -n)),
            endedAt: new Date(Date.UTC(2026, 0, 31, 0, -n, 30)),
            source: TimeEntrySource.AGENT,
            deviceId: null,
            project: null,
            task: null,
          } as unknown as TimeEntry;
        });
      }

      it('returns one page and a cursor at its oldest entry when more remain', async () => {
        const all = rows(201);
        const find = jest.fn().mockResolvedValue(all);
        const service = makeService({
          timeEntriesRepo: makeTimeEntriesRepo({ find }),
        });

        const page = await service.listPage('org-1', 'user-1');

        expect(page.entries).toHaveLength(200);
        expect(page.nextCursor).toEqual({
          startedAt: all[199].startedAt,
          id: all[199].id,
        });
        const call = find.mock.calls[0] as [{ take: number; order: unknown }];
        expect(call[0].take).toBe(201);
        expect(call[0].order).toEqual({ startedAt: 'DESC', id: 'DESC' });
      });

      it('returns no cursor on the last page', async () => {
        const service = makeService({
          timeEntriesRepo: makeTimeEntriesRepo({
            find: jest.fn().mockResolvedValue(rows(200)),
          }),
        });

        const page = await service.listPage('org-1', 'user-1');

        expect(page.entries).toHaveLength(200);
        expect(page.nextCursor).toBeNull();
      });

      it('starts strictly after the cursor, breaking startedAt ties by id', async () => {
        const find = jest.fn().mockResolvedValue([]);
        const service = makeService({
          timeEntriesRepo: makeTimeEntriesRepo({ find }),
        });
        const cursor = {
          startedAt: new Date('2026-01-15T09:00:00.000Z'),
          id: 'entry-0100',
        };

        await service.listPage(
          'org-1',
          'user-1',
          undefined,
          undefined,
          undefined,
          cursor,
        );

        const call = find.mock.calls[0] as [
          { where: Record<string, FindOperator<unknown>>[] },
        ];
        const [older, tied] = call[0].where;
        expect(older.startedAt.type).toBe('lessThan');
        expect(older.startedAt.value).toEqual(cursor.startedAt);
        expect(tied.startedAt.type).toBe('equal');
        expect(tied.startedAt.value).toEqual(cursor.startedAt);
        expect(tied.id.type).toBe('lessThan');
        expect(tied.id.value).toBe('entry-0100');
      });

      it('listAllInRange follows every page, so no entry beyond the first 200 is lost', async () => {
        const all = rows(450);
        const find = jest
          .fn()
          .mockResolvedValueOnce(all.slice(0, 201))
          .mockResolvedValueOnce(all.slice(200, 401))
          .mockResolvedValueOnce(all.slice(400));
        const service = makeService({
          timeEntriesRepo: makeTimeEntriesRepo({ find }),
        });

        const entries = await service.listAllInRange(
          'org-1',
          'user-1',
          undefined,
          new Date('2026-01-01T00:00:00.000Z'),
          new Date('2026-01-31T23:59:59.999Z'),
        );

        expect(find).toHaveBeenCalledTimes(3);
        expect(entries.map((entry) => entry.id)).toEqual(
          all.map((entry) => entry.id),
        );
      });
    });

    it('marks canEdit false for a plain member viewing their own entries', async () => {
      const ownEntry = {
        id: 'entry-1',
        membershipId: 'm-1',
        projectId: 'project-1',
        taskId: null,
        startedAt: new Date('2026-01-01T09:00:00Z'),
        endedAt: new Date('2026-01-01T10:00:00Z'),
        source: TimeEntrySource.WEB,
        deviceId: null,
        project: { name: 'Website', colour: 'blue' },
        task: null,
      } as unknown as TimeEntry;
      const timeEntriesRepo = makeTimeEntriesRepo({
        find: jest.fn().mockResolvedValue([ownEntry]),
      });
      const service = makeService({ timeEntriesRepo });

      const result = await service.list('org-1', 'user-1');

      expect(result[0].canEdit).toBe(false);
    });

    it('marks canEdit true for an admin who holds the Modify time grant', async () => {
      const ownEntry = {
        id: 'entry-1',
        membershipId: 'm-admin',
        projectId: 'project-1',
        taskId: null,
        startedAt: new Date('2026-01-01T09:00:00Z'),
        endedAt: new Date('2026-01-01T10:00:00Z'),
        source: TimeEntrySource.WEB,
        deviceId: null,
        project: { name: 'Website', colour: 'blue' },
        task: null,
      } as unknown as TimeEntry;
      const timeEntriesRepo = makeTimeEntriesRepo({
        find: jest.fn().mockResolvedValue([ownEntry]),
      });
      const membershipsRepo = makeMembershipsRepo({
        findOne: jest.fn().mockResolvedValue({
          id: 'm-admin',
          role: MembershipRole.ADMIN,
          timesheetModifyTime: 'add_edit',
        }),
      });
      const service = makeService({ timeEntriesRepo, membershipsRepo });

      const result = await service.list('org-1', 'admin-1');

      expect(result[0].canEdit).toBe(true);
    });

    it('marks canEdit true for an admin even with Modify time off — it governs everyone else', async () => {
      const service = makeService({
        timeEntriesRepo: makeTimeEntriesRepo({
          find: jest.fn().mockResolvedValue([
            {
              id: 'entry-1',
              membershipId: 'm-admin',
              projectId: 'project-1',
              taskId: null,
              startedAt: new Date('2026-01-01T09:00:00Z'),
              endedAt: new Date('2026-01-01T10:00:00Z'),
              source: TimeEntrySource.WEB,
              deviceId: null,
              project: { name: 'Website', colour: 'blue' },
              task: null,
            },
          ]),
        }),
        membershipsRepo: makeMembershipsRepo({
          findOne: jest.fn().mockResolvedValue({
            id: 'm-admin',
            role: MembershipRole.ADMIN,
            timesheetModifyTime: null,
          }),
        }),
      });

      const result = await service.list('org-1', 'admin-1');

      expect(result[0].canEdit).toBe(true);
    });

    it('reads the org Modify time fresh, so a change applies without a restart', async () => {
      const findOne = jest
        .fn()
        .mockResolvedValueOnce({ settings: { timesheetModifyTime: 'off' } })
        .mockResolvedValue({ settings: { timesheetModifyTime: 'add_edit' } });
      const service = makeService({
        timeEntriesRepo: makeTimeEntriesRepo({
          find: jest.fn().mockResolvedValue([
            {
              id: 'entry-1',
              membershipId: 'm-1',
              projectId: 'project-1',
              taskId: null,
              startedAt: new Date('2026-01-01T09:00:00Z'),
              endedAt: new Date('2026-01-01T10:00:00Z'),
              source: TimeEntrySource.WEB,
              deviceId: null,
              project: { name: 'Website', colour: 'blue' },
              task: null,
            },
          ]),
        }),
        organisationsRepo: { findOne } as unknown as Repository<Organisation>,
      });

      const before = await service.list('org-1', 'user-1');
      const after = await service.list('org-1', 'user-1');

      expect(before[0].canEdit).toBe(false);
      expect(after[0].canEdit).toBe(true);
    });

    it('marks canEdit true for a member granted the Modify time exception', async () => {
      const ownEntry = {
        id: 'entry-1',
        membershipId: 'm-1',
        projectId: 'project-1',
        taskId: null,
        startedAt: new Date('2026-01-01T09:00:00Z'),
        endedAt: new Date('2026-01-01T10:00:00Z'),
        source: TimeEntrySource.WEB,
        deviceId: null,
        project: { name: 'Website', colour: 'blue' },
        task: null,
      } as unknown as TimeEntry;
      const service = makeService({
        timeEntriesRepo: makeTimeEntriesRepo({
          find: jest.fn().mockResolvedValue([ownEntry]),
        }),
        membershipsRepo: makeMembershipsRepo({
          findOne: jest.fn().mockResolvedValue({
            id: 'm-1',
            role: MembershipRole.MEMBER,
            timesheetModifyTime: 'add_edit',
          }),
        }),
      });

      const result = await service.list('org-1', 'user-1');

      expect(result[0].canEdit).toBe(true);
    });

    it("lets an admin view another member's timesheet by membershipId", async () => {
      const otherEntry = {
        id: 'entry-1',
        membershipId: 'm-other',
        projectId: 'project-1',
        taskId: null,
        startedAt: new Date('2026-01-01T09:00:00Z'),
        endedAt: new Date('2026-01-01T10:00:00Z'),
        source: TimeEntrySource.WEB,
        deviceId: null,
        project: { name: 'Website', colour: 'blue' },
        task: null,
      } as unknown as TimeEntry;
      const find = jest.fn().mockResolvedValue([otherEntry]);
      const timeEntriesRepo = makeTimeEntriesRepo({ find });
      // The service calls memberships.findOne twice here — once to resolve
      // the caller (by userId), once to confirm the target exists (by id)
      // — so the mock needs to answer each differently, not return one
      // fixed value for both.
      const membershipsRepo = makeMembershipsRepo({
        findOne: jest.fn(
          (query: { where: { userId?: string; id?: string } }) =>
            query.where.userId
              ? Promise.resolve({
                  id: 'm-admin',
                  role: MembershipRole.ADMIN,
                  timesheetModifyTime: 'add_edit',
                })
              : Promise.resolve({ id: 'm-other', role: MembershipRole.MEMBER }),
        ),
      });
      const service = makeService({ timeEntriesRepo, membershipsRepo });

      const result = await service.list('org-1', 'admin-1', 'm-other');

      expect(find).toHaveBeenCalledWith(
        expect.objectContaining({ where: { membershipId: 'm-other' } }),
      );
      expect(result[0].canEdit).toBe(true);
    });

    it('rejects a manager viewing the timesheet of someone outside the teams they manage', async () => {
      const service = makeService({
        membershipsRepo: makeMembershipsRepo({
          findOne: jest.fn((options: { where: { userId?: string } }) =>
            Promise.resolve(
              options.where.userId
                ? {
                    id: 'm-manager',
                    role: MembershipRole.MANAGER,
                    teamMemberships: [{ teamId: 't-1', isManager: true }],
                  }
                : { id: 'm-other', teamMemberships: [{ teamId: 't-9' }] },
            ),
          ),
        }),
      });

      await expect(
        service.list('org-1', 'manager-1', 'm-other'),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('lets a manager view the timesheet of someone on a team they manage', async () => {
      const find = jest.fn().mockResolvedValue([]);
      const service = makeService({
        timeEntriesRepo: makeTimeEntriesRepo({ find }),
        membershipsRepo: makeMembershipsRepo({
          findOne: jest.fn((options: { where: { userId?: string } }) =>
            Promise.resolve(
              options.where.userId
                ? {
                    id: 'm-manager',
                    role: MembershipRole.MANAGER,
                    teamMemberships: [{ teamId: 't-1', isManager: true }],
                  }
                : {
                    id: 'm-other',
                    role: MembershipRole.MEMBER,
                    teamMemberships: [{ teamId: 't-1' }],
                  },
            ),
          ),
        }),
      });

      await service.list('org-1', 'manager-1', 'm-other');

      expect(find).toHaveBeenCalledWith(
        expect.objectContaining({ where: { membershipId: 'm-other' } }),
      );
    });

    it("rejects a plain member trying to view another member's timesheet", async () => {
      const service = makeService();

      await expect(
        service.list('org-1', 'user-1', 'm-other'),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  describe('activity level on listed entries', () => {
    function makeSample(
      periodStart: string,
      periodEnd: string,
      activePercentage: number,
    ): ActivitySample {
      return {
        periodStart: new Date(periodStart),
        periodEnd: new Date(periodEnd),
        activePercentage,
      } as ActivitySample;
    }

    function listWith(
      samples: ActivitySample[],
      entry: Partial<TimeEntry>,
      /** The organisation's Record activity default; undefined leaves it
       * unset, which resolves to on. */
      activityTrackingEnabled?: boolean,
    ) {
      const listed = {
        id: 'entry-1',
        membershipId: 'm-1',
        projectId: 'project-1',
        taskId: null,
        startedAt: new Date('2026-01-05T09:00:00Z'),
        endedAt: new Date('2026-01-05T10:00:00Z'),
        source: TimeEntrySource.AGENT,
        deviceId: null,
        project: { name: 'Website', colour: 'blue' },
        task: null,
        ...entry,
      } as unknown as TimeEntry;
      const service = makeService({
        timeEntriesRepo: makeTimeEntriesRepo({
          find: jest.fn().mockResolvedValue([listed]),
        }),
        activitySamplesRepo: makeActivitySamplesRepo(samples),
        ...(activityTrackingEnabled === undefined
          ? {}
          : {
              organisationsRepo: {
                findOne: jest.fn().mockResolvedValue({
                  settings: { timezone: 'UTC', activityTrackingEnabled },
                }),
              } as unknown as Repository<Organisation>,
            }),
      });
      return service.list('org-1', 'user-1');
    }

    it('lists why the Device ended an entry', async () => {
      const result = await listWith([], {
        stopReason: 'sleep',
      });

      expect(result[0].stopReason).toBe('sleep');
    });

    it('lists an entry the server closed for want of contact as such', async () => {
      // The sweeper ends an entry whose Device went quiet; nobody sent a
      // stop, so this is the only way that reason reaches the timesheet.
      const result = await listWith([], {
        stopReason: null,
        closedAsAbandoned: true,
        deviceId: 'device-1',
      });

      expect(result[0].stopReason).toBe('no_contact');
    });

    it('lists no reason for an entry the person stopped', async () => {
      const result = await listWith([], {
        stopReason: null,
        closedAsAbandoned: false,
      });

      expect(result[0].stopReason).toBeNull();
    });

    it('averages the samples covering an entry', async () => {
      const result = await listWith(
        [
          makeSample('2026-01-05T09:00:00Z', '2026-01-05T09:30:00Z', 40),
          makeSample('2026-01-05T09:30:00Z', '2026-01-05T10:00:00Z', 80),
        ],
        {},
      );

      expect(result[0].activePercentage).toBe(60);
    });

    // Sample periods are fixed 10-minute blocks and rarely line up with an
    // entry, so one half outside it should count half.
    it('weights a sample by how much of it falls inside the entry', async () => {
      const result = await listWith(
        [
          makeSample('2026-01-05T08:00:00Z', '2026-01-05T09:30:00Z', 0),
          makeSample('2026-01-05T09:30:00Z', '2026-01-05T10:00:00Z', 100),
        ],
        {},
      );

      // 30 min at 0% and 30 min at 100%, not 90 min at 0% and 30 at 100%.
      expect(result[0].activePercentage).toBe(50);
    });

    it('adds up the keystrokes, clicks and movement inside the entry', async () => {
      const result = await listWith(
        [
          {
            ...makeSample('2026-01-05T08:50:00Z', '2026-01-05T09:10:00Z', 50),
            keystrokes: 200,
            mouseClicks: 20,
            mouseMovement: 4000,
          },
          {
            ...makeSample('2026-01-05T09:10:00Z', '2026-01-05T09:20:00Z', 50),
            keystrokes: 30,
            mouseClicks: 3,
            mouseMovement: 600,
          },
        ],
        {},
      );

      // Half of the first sample falls inside the entry, all of the second.
      expect(result[0].inputCounts).toEqual({
        keystrokes: 130,
        mouseClicks: 13,
        mouseMovement: 2600,
      });
    });

    it('reports counts as null, not 0, when the agent could not count them', async () => {
      const result = await listWith(
        [makeSample('2026-01-05T09:00:00Z', '2026-01-05T09:10:00Z', 70)],
        {},
      );

      expect(result[0].activePercentage).toBe(70);
      expect(result[0].inputCounts).toBeNull();
    });

    // Null, not 0 — "nothing was measured" is a different claim from "they
    // did nothing".
    it('reports null when no sample covers the entry', async () => {
      const result = await listWith(
        [makeSample('2026-01-05T14:00:00Z', '2026-01-05T14:10:00Z', 90)],
        {},
      );

      expect(result[0].activePercentage).toBeNull();
    });

    // A running timer uploads a closed period every ten minutes, so the
    // measurements exist well before the entry stops — dashing the row out
    // until then hid real data.
    it('reports what a running entry has measured so far', async () => {
      const result = await listWith(
        [makeSample('2026-01-05T09:00:00Z', '2026-01-05T09:10:00Z', 90)],
        { endedAt: null },
      );

      expect(result[0].activePercentage).toBe(90);
    });

    // The un-sampled remainder of a running entry must not drag the average
    // down: only measured time is averaged, never the whole span.
    it('does not dilute a running entry with its not-yet-sampled tail', async () => {
      const result = await listWith(
        [makeSample('2026-01-05T09:00:00Z', '2026-01-05T09:10:00Z', 80)],
        { startedAt: new Date('2026-01-05T09:00:00Z'), endedAt: null },
      );

      // 80, not 80 scaled down by the hours since 09:10.
      expect(result[0].activePercentage).toBe(80);
    });

    it('still reports null for a timer whose first period has not closed', async () => {
      const result = await listWith([], { endedAt: null });

      expect(result[0].activePercentage).toBeNull();
      expect(result[0].activityCoveredSeconds).toBeNull();
      expect(result[0].activityMeasurableSeconds).toBeNull();
    });

    // Record activity switched on part-way through a completed entry: the
    // 90% is true of the ten minutes measured, and says nothing about the
    // fifty minutes tracked. Coverage is what keeps it from reading as a
    // claim about the whole entry.
    it('reports coverage well short of the span when recording started part-way through', async () => {
      const result = await listWith(
        [makeSample('2026-01-05T09:40:00Z', '2026-01-05T09:50:00Z', 90)],
        {
          startedAt: new Date('2026-01-05T09:00:00Z'),
          endedAt: new Date('2026-01-05T09:50:00Z'),
        },
      );

      expect(result[0].activePercentage).toBe(90);
      expect(result[0].activityCoveredSeconds).toBe(600);
      expect(result[0].activityMeasurableSeconds).toBe(3000);
    });

    it('reports coverage matching the span when the whole entry was measured', async () => {
      const result = await listWith(
        [makeSample('2026-01-05T09:00:00Z', '2026-01-05T10:00:00Z', 70)],
        {},
      );

      expect(result[0].activityCoveredSeconds).toBe(3600);
      expect(result[0].activityMeasurableSeconds).toBe(3600);
    });

    // So the timesheet can say *why* the cell is blank rather than showing
    // an unexplained dash.
    it('marks entries as not recorded when Record activity is off', async () => {
      const result = await listWith(
        [makeSample('2026-01-05T14:00:00Z', '2026-01-05T14:10:00Z', 90)],
        {},
        false,
      );

      expect(result[0].activePercentage).toBeNull();
      expect(result[0].activityRecorded).toBe(false);
    });

    // Switching it off must not blank out what was already measured.
    it('keeps a measured percentage visible after Record activity goes off', async () => {
      const result = await listWith(
        [makeSample('2026-01-05T09:00:00Z', '2026-01-05T10:00:00Z', 70)],
        {},
        false,
      );

      expect(result[0].activePercentage).toBe(70);
      expect(result[0].activityRecorded).toBe(false);
    });

    // A new Organisation starts with Record activity off; the ones that
    // predate the setting were backfilled with an explicit `true`.
    it('reports activity as not recorded when an organisation has never set it', async () => {
      const result = await listWith(
        [makeSample('2026-01-05T09:00:00Z', '2026-01-05T10:00:00Z', 70)],
        {},
      );

      expect(result[0].activityRecorded).toBe(false);
    });

    it('reports activity as recorded for an organisation that has it on', async () => {
      const result = await listWith(
        [makeSample('2026-01-05T09:00:00Z', '2026-01-05T10:00:00Z', 70)],
        {},
        true,
      );

      expect(result[0].activityRecorded).toBe(true);
      expect(result[0].activePercentage).toBe(70);
    });
  });

  describe('listCoveringWindow', () => {
    function makeQueryBuilderRepo(rows: unknown[] = []) {
      const queryBuilder = {
        select: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue(rows),
      };
      const createQueryBuilder = jest.fn().mockReturnValue(queryBuilder);
      const repo = {
        createQueryBuilder,
      } as unknown as Repository<TimeEntry>;
      return { repo, queryBuilder, createQueryBuilder };
    }

    it('queries overlap (not containment) scoped to the org and membership', async () => {
      const { repo, queryBuilder, createQueryBuilder } = makeQueryBuilderRepo();
      const service = makeService({ timeEntriesRepo: repo });
      const start = new Date('2026-01-05T00:00:00.000Z');
      const end = new Date('2026-01-06T00:00:00.000Z');

      await service.listCoveringWindow('org-1', 'm-1', start, end);

      expect(createQueryBuilder).toHaveBeenCalledWith('entry');
      expect(queryBuilder.where).toHaveBeenCalledWith(
        'entry.organisationId = :organisationId',
        { organisationId: 'org-1' },
      );
      expect(queryBuilder.andWhere).toHaveBeenCalledWith(
        'entry.membershipId = :membershipId',
        { membershipId: 'm-1' },
      );
      expect(queryBuilder.andWhere).toHaveBeenCalledWith(
        'entry.startedAt < :end',
        { end },
      );
      expect(queryBuilder.andWhere).toHaveBeenCalledWith(
        '(entry.endedAt IS NULL OR entry.endedAt > :start)',
        { start },
      );
    });

    it('returns the rows from the query builder', async () => {
      const rows = [
        { id: 'e-1', projectId: 'p-1', startedAt: new Date(), endedAt: null },
      ];
      const { repo } = makeQueryBuilderRepo(rows);
      const service = makeService({ timeEntriesRepo: repo });

      const result = await service.listCoveringWindow(
        'org-1',
        'm-1',
        new Date('2026-01-05T00:00:00.000Z'),
        new Date('2026-01-06T00:00:00.000Z'),
      );

      expect(result).toBe(rows);
    });
  });

  describe('hasRunningEntryForProject', () => {
    it('returns true when a running entry exists for the project', async () => {
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: jest.fn().mockResolvedValue(runningEntry),
      });
      const service = makeService({ timeEntriesRepo });

      await expect(
        service.hasRunningEntryForProject('project-1'),
      ).resolves.toBe(true);
    });

    it('returns false when none exists', async () => {
      const service = makeService();

      await expect(
        service.hasRunningEntryForProject('project-1'),
      ).resolves.toBe(false);
    });
  });

  describe('closeEntriesFromDevicesThatWentAway', () => {
    /** Only what the closer touches: the entry, and a transaction to save it. */
    function openEntry(startedAt: Date): TimeEntry {
      return {
        id: 'entry-abandoned',
        organisationId: 'org-1',
        membershipId: 'm-1',
        projectId: 'project-1',
        taskId: null,
        startedAt,
        endedAt: null,
        source: TimeEntrySource.AGENT,
        deviceId: 'device-1',
      } as TimeEntry;
    }

    function transactionOver(entry: TimeEntry) {
      const saved = { ...entry };
      const deleted: unknown[] = [];
      const manager = {
        findOne: jest.fn().mockResolvedValue(saved),
        delete: jest.fn((_entity: unknown, criteria: unknown) => {
          deleted.push(criteria);
          return Promise.resolve({ affected: 1 });
        }),
        save: jest.fn((row: TimeEntry) => {
          Object.assign(saved, row);
          return Promise.resolve(saved);
        }),
        getRepository: jest.fn(() => ({
          findOne: jest.fn().mockResolvedValue(null),
          save: jest.fn(),
        })),
      };
      return {
        saved,
        deleted,
        dataSource: {
          transaction: jest.fn((cb: (m: unknown) => unknown) => cb(manager)),
        },
      };
    }

    /** An entry still open, on a device last heard from at `lastSeenAt`. */
    function abandoned(startedAt: Date, lastSeenAt: Date) {
      const entry = openEntry(startedAt);
      return {
        entry,
        repo: makeTimeEntriesRepo({
          createQueryBuilder: jest.fn(() => ({
            innerJoin: jest.fn().mockReturnThis(),
            where: jest.fn().mockReturnThis(),
            andWhere: jest.fn().mockReturnThis(),
            select: jest.fn().mockReturnThis(),
            addSelect: jest.fn().mockReturnThis(),
            take: jest.fn().mockReturnThis(),
            getRawAndEntities: jest.fn().mockResolvedValue({
              entities: [entry],
              raw: [{ device_lastSeenAt: lastSeenAt }],
            }),
          })),
        } as unknown as Partial<Repository<TimeEntry>>),
      };
    }

    /**
     * The reported case: worked from 18:51, suspended the machine, opened
     * the app again at 09:51 the next morning — and the timesheet billed the
     * night. The closing stop never reached the server, so nothing ended it.
     */
    it('ends the entry where the device was last heard from', async () => {
      const startedAt = new Date('2026-10-08T15:51:00.000Z');
      const lastSeenAt = new Date('2026-10-08T15:51:40.000Z');
      const { entry, repo } = abandoned(startedAt, lastSeenAt);
      const tx = transactionOver(entry);
      const service = makeService({
        timeEntriesRepo: repo,
        dataSource: tx.dataSource,
      });

      await service.closeEntriesFromDevicesThatWentAway(
        new Date('2026-10-09T06:51:00.000Z'),
      );

      expect(tx.saved.endedAt).toEqual(lastSeenAt);
    });

    /**
     * The end it wrote is a guess at where the person stopped, not a
     * record of it — and a Device that was merely offline will come back
     * with the real answer. Marking it is what lets `stop` tell this
     * apart from an entry somebody actually ended, and so correct the one
     * without ever reopening the other.
     */
    it('marks what it closed as abandoned, so a returning device can correct it', async () => {
      const lastSeenAt = new Date('2026-10-08T15:51:40.000Z');
      const { entry, repo } = abandoned(
        new Date('2026-10-08T15:51:00.000Z'),
        lastSeenAt,
      );
      const tx = transactionOver(entry);
      const service = makeService({
        timeEntriesRepo: repo,
        dataSource: tx.dataSource,
      });

      await service.closeEntriesFromDevicesThatWentAway(
        new Date('2026-10-09T06:51:00.000Z'),
      );

      expect(tx.saved.closedAsAbandoned).toBe(true);
    });

    /**
     * What the split leaves behind when it carries an abandoned timer past
     * midnight: a half that begins hours after the machine went. It holds no
     * worked time and never did, so it is removed rather than kept as a
     * zero-length record of nothing.
     */
    it('removes an entry that began after its device went', async () => {
      const startedAt = new Date('2026-10-09T00:00:00.000Z'); // the boundary
      const { entry, repo } = abandoned(
        startedAt,
        new Date('2026-10-08T15:51:40.000Z'),
      );
      const tx = transactionOver(entry);
      const service = makeService({
        timeEntriesRepo: repo,
        dataSource: tx.dataSource,
      });

      await service.closeEntriesFromDevicesThatWentAway(
        new Date('2026-10-09T06:51:00.000Z'),
      );

      expect(tx.deleted).toEqual([{ id: 'entry-abandoned' }]);
      expect(tx.saved.endedAt).toBeNull();
    });

    /**
     * A phone goes quiet as soon as it is pocketed — iOS and Android suspend
     * the app — while its person keeps working, so its silence can't be read
     * as having stopped. Only desktop Devices are swept.
     */
    it('leaves timers on phones running however long they have been quiet', async () => {
      const andWhere = jest.fn().mockReturnThis();
      const repo = makeTimeEntriesRepo({
        createQueryBuilder: jest.fn(() => ({
          innerJoin: jest.fn().mockReturnThis(),
          where: jest.fn().mockReturnThis(),
          andWhere,
          select: jest.fn().mockReturnThis(),
          addSelect: jest.fn().mockReturnThis(),
          take: jest.fn().mockReturnThis(),
          getRawAndEntities: jest
            .fn()
            .mockResolvedValue({ entities: [], raw: [] }),
        })),
      } as unknown as Partial<Repository<TimeEntry>>);
      const service = makeService({ timeEntriesRepo: repo });

      await service.closeEntriesFromDevicesThatWentAway(
        new Date('2026-10-09T06:51:00.000Z'),
      );

      expect(andWhere).toHaveBeenCalledWith(
        'device.platform NOT IN (:...mobilePlatforms)',
        { mobilePlatforms: ['ios', 'android'] },
      );
    });

    /**
     * Ordering matters: the split would otherwise carry the entry past
     * midnight, and the half after it starts later than the device was last
     * seen — so there would be no honest instant left to end it at.
     */
    it('runs before the day-boundary split', async () => {
      const startedAt = new Date('2026-10-08T15:51:00.000Z');
      const lastSeenAt = new Date('2026-10-08T15:51:40.000Z');
      const { entry, repo } = abandoned(startedAt, lastSeenAt);
      const tx = transactionOver(entry);
      const service = makeService({
        timeEntriesRepo: repo,
        dataSource: tx.dataSource,
      });
      const closer = jest.spyOn(service, 'closeEntriesFromDevicesThatWentAway');

      await service.splitRunningEntriesAcrossDayBoundary();

      expect(closer).toHaveBeenCalled();
      expect(tx.saved.endedAt).toEqual(lastSeenAt);
    });
  });

  describe('completedWorkedTotals', () => {
    const at = (time: string) => new Date(`2026-10-16T${time}:00.000Z`);
    function entry(
      id: string,
      startedAt: Date,
      endedAt: Date | null,
      projectId: string | null = null,
    ): TimeEntry {
      return { id, projectId, startedAt, endedAt } as TimeEntry;
    }

    async function totalsFor(entries: TimeEntry[]) {
      const service = makeService({
        timeEntriesRepo: makeTimeEntriesRepo({
          find: jest.fn().mockResolvedValue(entries),
        }),
      });
      return service.completedWorkedTotals(
        'org-1',
        'user-1',
        at('00:00'),
        at('23:59'),
      );
    }

    it('counts time two finished entries share once', async () => {
      const totals = await totalsFor([
        entry('web', at('11:00'), at('12:00')),
        entry('desktop', at('11:30'), at('12:30')),
      ]);

      expect(totals.workedSeconds).toBe(90 * 60);
    });

    it('leaves out what a still-open entry covers, so the live clock is not added to it twice', async () => {
      // The web finished 11:00-12:00; the desktop has run since 11:30. The
      // client ticks the desktop's own time from 11:30, so the baseline is
      // only the 30 minutes before it.
      const totals = await totalsFor([
        entry('web', at('11:00'), at('12:00')),
        entry('desktop', at('11:30'), null),
      ]);

      expect(totals.workedSeconds).toBe(30 * 60);
    });

    it("totals one Device's own entries alone, without the web's", async () => {
      const entries = [
        { ...entry('web', at('11:00'), at('12:00')), deviceId: null },
        { ...entry('desktop', at('11:30'), at('12:30')), deviceId: 'device-1' },
      ] as TimeEntry[];
      const service = makeService({
        timeEntriesRepo: makeTimeEntriesRepo({
          find: jest.fn().mockResolvedValue(entries),
        }),
      });

      const totals = await service.completedWorkedTotals(
        'org-1',
        'user-1',
        at('00:00'),
        at('23:59'),
        'device-1',
      );

      expect(totals.deviceSeconds).toBe(60 * 60);
      expect(totals.workedSeconds).toBe(90 * 60);
    });

    it('applies the same rule per Project', async () => {
      const totals = await totalsFor([
        entry('web', at('11:00'), at('12:00'), 'project-1'),
        entry('desktop', at('11:30'), null, 'project-1'),
      ]);

      expect(totals.projects).toEqual([
        { projectId: 'project-1', seconds: 30 * 60 },
      ]);
    });
  });

  describe('closeWebEntriesThatWentAway', () => {
    function webEntry(startedAt: Date, lastSeenAt: Date | null): TimeEntry {
      return {
        id: 'entry-web',
        organisationId: 'org-1',
        membershipId: 'm-1',
        projectId: 'project-1',
        taskId: null,
        startedAt,
        endedAt: null,
        source: TimeEntrySource.WEB,
        deviceId: null,
        lastSeenAt,
      } as TimeEntry;
    }

    function transactionOver(entry: TimeEntry) {
      const saved = { ...entry };
      const deleted: unknown[] = [];
      const manager = {
        findOne: jest.fn().mockResolvedValue(saved),
        delete: jest.fn((_entity: unknown, criteria: unknown) => {
          deleted.push(criteria);
          return Promise.resolve({ affected: 1 });
        }),
        save: jest.fn((row: TimeEntry) => {
          Object.assign(saved, row);
          return Promise.resolve(saved);
        }),
        getRepository: jest.fn(() => ({
          findOne: jest.fn().mockResolvedValue(null),
          save: jest.fn(),
        })),
      };
      return {
        saved,
        deleted,
        dataSource: {
          transaction: jest.fn((cb: (m: unknown) => unknown) => cb(manager)),
        },
      };
    }

    /** The reported case: the machine was switched off with the timer running. */
    it('ends the entry where its browser was last heard from', async () => {
      const lastSeenAt = new Date('2026-10-08T15:51:40.000Z');
      const entry = webEntry(new Date('2026-10-08T15:00:00.000Z'), lastSeenAt);
      const tx = transactionOver(entry);
      const find = jest.fn().mockResolvedValue([entry]);
      const service = makeService({
        timeEntriesRepo: makeTimeEntriesRepo({ find }),
        dataSource: tx.dataSource,
      });

      await service.closeWebEntriesThatWentAway(
        new Date('2026-10-09T06:51:00.000Z'),
      );

      expect(tx.saved.endedAt).toEqual(lastSeenAt);
    });

    it('only looks at open entries with no device, unheard of for the grace period', async () => {
      const find = jest.fn().mockResolvedValue([]);
      const service = makeService({
        timeEntriesRepo: makeTimeEntriesRepo({ find }),
      });

      await service.closeWebEntriesThatWentAway(
        new Date('2026-10-09T06:51:00.000Z'),
      );

      const where = (
        find.mock.calls[0] as [{ where: Record<string, unknown> }]
      )[0].where;
      expect(where).toEqual({
        endedAt: expect.anything() as unknown,
        deviceId: expect.anything() as unknown,
        lastSeenAt: expect.anything() as unknown,
      });
    });

    /** What a midnight split leaves behind when it carries an abandoned timer. */
    it('removes an entry that began after its browser went', async () => {
      const entry = webEntry(
        new Date('2026-10-09T00:00:00.000Z'),
        new Date('2026-10-08T15:51:40.000Z'),
      );
      const tx = transactionOver(entry);
      const service = makeService({
        timeEntriesRepo: makeTimeEntriesRepo({
          find: jest.fn().mockResolvedValue([entry]),
        }),
        dataSource: tx.dataSource,
      });

      await service.closeWebEntriesThatWentAway(
        new Date('2026-10-09T06:51:00.000Z'),
      );

      expect(tx.deleted).toEqual([{ id: 'entry-web' }]);
      expect(tx.saved.endedAt).toBeNull();
    });
  });

  describe('splitRunningEntriesAcrossDayBoundary', () => {
    // A hand-rolled fake transaction/manager backed by a plain in-memory
    // map — the shared `makeDataSource()` helper always resolves `findOne`
    // to a single fixed value, but this method re-fetches fresh state once
    // per day boundary crossed (potentially several times per entry), so it
    // needs a manager that actually reflects prior saves within the test.
    function makeFakeDataSource(
      initialEntries: TimeEntry[],
      initialPauses: TimeEntryPause[] = [],
    ) {
      const entries = new Map(initialEntries.map((e) => [e.id, { ...e }]));
      const pauses = new Map(initialPauses.map((p) => [p.id, { ...p }]));
      let nextId = 1;

      const pausesRepo = {
        findOne: jest.fn(
          ({
            where,
          }: {
            where: { timeEntryId: string; resumedAt: unknown };
          }) => {
            for (const pause of pauses.values()) {
              if (
                pause.timeEntryId === where.timeEntryId &&
                pause.resumedAt === null
              ) {
                return Promise.resolve(pause);
              }
            }
            return Promise.resolve(null);
          },
        ),
        save: jest.fn((pause: TimeEntryPause) => {
          const id = pause.id ?? `pause-${nextId++}`;
          const saved = { ...pause, id };
          pauses.set(id, saved);
          return Promise.resolve(saved);
        }),
        create: jest.fn(
          (input: Partial<TimeEntryPause>) => input as TimeEntryPause,
        ),
      };

      const manager = {
        findOne: jest.fn(
          (_entity: unknown, { where }: { where: { id: string } }) => {
            const found = entries.get(where.id);
            return Promise.resolve(found ? { ...found } : null);
          },
        ),
        save: jest.fn((entity: TimeEntry) => {
          const id = entity.id ?? `entry-${nextId++}`;
          const saved = { ...entity, id };
          entries.set(id, saved);
          return Promise.resolve(saved);
        }),
        create: jest.fn(
          (_entity: unknown, input: Partial<TimeEntry>) => input as TimeEntry,
        ),
        getRepository: jest.fn().mockReturnValue(pausesRepo),
      };

      const transaction = jest.fn(
        (fn: (manager: typeof manager) => Promise<unknown>) => fn(manager),
      );

      return { dataSource: { transaction } as unknown, entries, pauses };
    }

    function makeRunningEntry(
      overrides: Partial<TimeEntry> & { id: string; startedAt: Date },
    ): TimeEntry {
      return {
        organisationId: 'org-1',
        membershipId: 'm-1',
        projectId: 'project-1',
        taskId: 'task-1',
        endedAt: null,
        source: TimeEntrySource.WEB,
        deviceId: null,
        ...overrides,
      } as TimeEntry;
    }

    afterEach(() => {
      jest.useRealTimers();
    });

    it('closes an overnight entry at local midnight and opens a new one for today', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-01-06T10:00:00.000Z'));
      const original = makeRunningEntry({
        id: 'entry-orig',
        startedAt: new Date('2026-01-05T09:00:00.000Z'),
      });
      const fake = makeFakeDataSource([original]);
      const timeEntriesRepo = makeTimeEntriesRepo({
        find: jest.fn().mockResolvedValue([original]),
      });
      const service = makeService({
        timeEntriesRepo,
        dataSource: fake.dataSource,
      });

      await service.splitRunningEntriesAcrossDayBoundary();

      const oldEntry = fake.entries.get('entry-orig')!;
      expect(oldEntry.endedAt).toEqual(new Date('2026-01-06T00:00:00.000Z'));

      const newEntries = [...fake.entries.values()].filter(
        (e) => e.id !== 'entry-orig',
      );
      expect(newEntries).toHaveLength(1);
      expect(newEntries[0]).toMatchObject({
        startedAt: new Date('2026-01-06T00:00:00.000Z'),
        endedAt: null,
        projectId: 'project-1',
        taskId: 'task-1',
        membershipId: 'm-1',
      });
    });

    it('marks a device half it carries past midnight as the guess it is', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-01-06T10:00:00.000Z'));
      const original = makeRunningEntry({
        id: 'entry-orig',
        deviceId: 'device-1',
        startedAt: new Date('2026-01-05T09:00:00.000Z'),
      });
      const fake = makeFakeDataSource([original]);
      const service = makeService({
        timeEntriesRepo: makeTimeEntriesRepo({
          find: jest.fn().mockResolvedValue([original]),
        }),
        dataSource: fake.dataSource,
      });

      await service.splitRunningEntriesAcrossDayBoundary();

      // The device may have stopped hours before this boundary and been
      // unable to say so; `entryToCorrect` is how it says so later.
      expect(fake.entries.get('entry-orig')!.closedAsAbandoned).toBe(true);
    });

    it('leaves a web half alone — a closed browser has no stop to replay', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-01-06T10:00:00.000Z'));
      const original = makeRunningEntry({
        id: 'entry-orig',
        startedAt: new Date('2026-01-05T09:00:00.000Z'),
      });
      const fake = makeFakeDataSource([original]);
      const service = makeService({
        timeEntriesRepo: makeTimeEntriesRepo({
          find: jest.fn().mockResolvedValue([original]),
        }),
        dataSource: fake.dataSource,
      });

      await service.splitRunningEntriesAcrossDayBoundary();

      expect(fake.entries.get('entry-orig')!.closedAsAbandoned).toBeFalsy();
    });

    it('catches a multi-day-old entry fully up in one call', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-01-08T12:00:00.000Z'));
      const original = makeRunningEntry({
        id: 'entry-orig',
        startedAt: new Date('2026-01-05T09:00:00.000Z'),
      });
      const fake = makeFakeDataSource([original]);
      const timeEntriesRepo = makeTimeEntriesRepo({
        find: jest.fn().mockResolvedValue([original]),
      });
      const service = makeService({
        timeEntriesRepo,
        dataSource: fake.dataSource,
      });

      await service.splitRunningEntriesAcrossDayBoundary();

      // Jan 5 -> Jan 6 -> Jan 7 -> Jan 8 (today, still open) — 3 splits.
      expect(fake.entries.size).toBe(4);
      const stillOpen = [...fake.entries.values()].find(
        (e) => e.endedAt === null,
      );
      expect(stillOpen?.startedAt).toEqual(
        new Date('2026-01-08T00:00:00.000Z'),
      );
    });

    /**
     * The 3:00 AM bug. Production runs UTC, so splitting at the *server's*
     * midnight cut an EAT team's day at 03:00 local and left everyone with
     * an entry starting at an hour they had not worked.
     */
    it("cuts at the organisation's midnight, not the server's", async () => {
      // 10:00 UTC, well past both midnights.
      jest.useFakeTimers().setSystemTime(new Date('2026-01-06T10:00:00.000Z'));
      const original = makeRunningEntry({
        id: 'entry-orig',
        startedAt: new Date('2026-01-05T09:00:00.000Z'),
      });
      const fake = makeFakeDataSource([original], []);
      const service = makeService({
        timeEntriesRepo: makeTimeEntriesRepo({
          find: jest.fn().mockResolvedValue([original]),
        }),
        // Africa/Nairobi is UTC+3, so its midnight is 21:00 UTC the day
        // before — three hours earlier than the server's.
        organisationsRepo: makeOrganisationsRepo('Africa/Nairobi'),
        dataSource: fake.dataSource,
      });

      await service.splitRunningEntriesAcrossDayBoundary();

      const next = [...fake.entries.values()].find(
        (e) => e.id !== 'entry-orig',
      )!;
      expect(next.startedAt.toISOString()).toBe('2026-01-05T21:00:00.000Z');
    });

    it("splits a west-of-UTC organisation's timer at its own midnight, not the next UTC one", async () => {
      // 01:00 on Tue 17 Nov in Los Angeles — UTC's midnight was 9 hours ago.
      jest.useFakeTimers().setSystemTime(new Date('2026-11-17T09:00:00.000Z'));
      const original = makeRunningEntry({
        id: 'entry-orig',
        // 21:00 on Mon 16 Nov in LA, after UTC's midnight: the old single
        // UTC cut-off never selected it until the next UTC midnight.
        startedAt: new Date('2026-11-17T05:00:00.000Z'),
      });
      const fake = makeFakeDataSource([original]);
      const find = jest.fn().mockResolvedValue([original]);
      const service = makeService({
        timeEntriesRepo: makeTimeEntriesRepo({ find }),
        organisationsRepo: makeOrganisationsRepo('America/Los_Angeles'),
        dataSource: fake.dataSource,
      });

      await service.splitRunningEntriesAcrossDayBoundary();

      // Oldest first, so a batch is never spent on entries that aren't due.
      expect(splitCutOffs(find)).toEqual(['2026-11-17T08:00:00.000Z']);
      expect(fake.entries.get('entry-orig')!.endedAt).toEqual(
        new Date('2026-11-17T08:00:00.000Z'),
      );
    });

    it('selects each timezone against its own midnight', async () => {
      // 22:00 UTC: already Tuesday in Nairobi, still Monday in UTC and LA.
      jest.useFakeTimers().setSystemTime(new Date('2026-11-16T22:00:00.000Z'));
      const find = jest.fn().mockResolvedValue([]);
      const service = makeService({
        timeEntriesRepo: makeTimeEntriesRepo({ find }),
        organisationsRepo: makeZonesRepo([
          'Africa/Nairobi',
          'UTC',
          'America/Los_Angeles',
        ]),
      });

      await service.splitRunningEntriesAcrossDayBoundary();

      expect(splitCutOffs(find)).toEqual([
        '2026-11-16T21:00:00.000Z',
        '2026-11-16T00:00:00.000Z',
        '2026-11-16T08:00:00.000Z',
      ]);
    });

    it("falls back to UTC for a timezone Intl can't read, without stopping the others", async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-11-17T10:00:00.000Z'));
      const find = jest.fn().mockResolvedValue([]);
      const service = makeService({
        timeEntriesRepo: makeTimeEntriesRepo({ find }),
        organisationsRepo: makeZonesRepo(['Not/AZone', 'Africa/Nairobi']),
      });

      await service.splitRunningEntriesAcrossDayBoundary();

      expect(splitCutOffs(find)).toEqual([
        '2026-11-17T00:00:00.000Z',
        '2026-11-16T21:00:00.000Z',
      ]);
    });

    // Pausing ends an entry now, so no open pause can reach midnight. The
    // splitter used to close one at the boundary and open another on the
    // new entry, which manufactured rows holding nothing but a pause.
    it('leaves pause spans alone entirely', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-01-06T10:00:00.000Z'));
      const original = makeRunningEntry({
        id: 'entry-orig',
        startedAt: new Date('2026-01-05T09:00:00.000Z'),
      });
      const fake = makeFakeDataSource([original], []);
      const service = makeService({
        timeEntriesRepo: makeTimeEntriesRepo({
          find: jest.fn().mockResolvedValue([original]),
        }),
        dataSource: fake.dataSource,
      });

      await service.splitRunningEntriesAcrossDayBoundary();

      expect(fake.pauses.size).toBe(0);
      expect([...fake.entries.values()]).toHaveLength(2);
    });

    it('still splits into a positive-duration entry when startedAt is already exactly a previous midnight', async () => {
      // The steady-state shape this job's own output takes the night after
      // it first runs.
      jest.useFakeTimers().setSystemTime(new Date('2026-01-07T08:00:00.000Z'));
      const original = makeRunningEntry({
        id: 'entry-orig',
        startedAt: new Date('2026-01-06T00:00:00.000Z'),
      });
      const fake = makeFakeDataSource([original]);
      const timeEntriesRepo = makeTimeEntriesRepo({
        find: jest.fn().mockResolvedValue([original]),
      });
      const service = makeService({
        timeEntriesRepo,
        dataSource: fake.dataSource,
      });

      await service.splitRunningEntriesAcrossDayBoundary();

      const oldEntry = fake.entries.get('entry-orig')!;
      expect(oldEntry.endedAt).toEqual(new Date('2026-01-07T00:00:00.000Z'));
      expect(oldEntry.endedAt!.getTime()).toBeGreaterThan(
        oldEntry.startedAt.getTime(),
      );
    });

    it('leaves an entry that started today untouched', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-01-06T15:00:00.000Z'));
      const original = makeRunningEntry({
        id: 'entry-today',
        startedAt: new Date('2026-01-06T09:00:00.000Z'),
      });
      const fake = makeFakeDataSource([original]);
      const timeEntriesRepo = makeTimeEntriesRepo({
        find: jest.fn().mockResolvedValue([original]),
      });
      const service = makeService({
        timeEntriesRepo,
        dataSource: fake.dataSource,
      });

      await service.splitRunningEntriesAcrossDayBoundary();

      expect(fake.entries.size).toBe(1);
      const entry = fake.entries.get('entry-today')!;
      expect(entry.endedAt).toBeNull();
    });
  });

  describe('overlaps and merging', () => {
    const at = (hhmm: string) => new Date(`2026-01-01T${hhmm}:00.000Z`);

    function adminMemberships() {
      return makeMembershipsRepo({
        findOne: jest.fn().mockResolvedValue({
          id: 'm-admin',
          role: MembershipRole.ADMIN,
          timesheetModifyTime: 'add_edit',
        }),
      });
    }

    // A desktop entry 10:00–11:00 with a 10:20–10:30 break.
    const tracked = {
      id: 'entry-tracked',
      membershipId: 'm-admin',
      projectId: 'project-1',
      taskId: null,
      startedAt: at('10:00'),
      endedAt: at('11:00'),
      source: TimeEntrySource.AGENT,
      deviceId: 'device-a',
      project: { name: 'Website' },
    } as unknown as TimeEntry;
    const trackedBreak = {
      id: 'pause-1',
      timeEntryId: 'entry-tracked',
      pausedAt: at('10:20'),
      resumedAt: at('10:30'),
    } as TimeEntryPause;

    function setup(clash: TimeEntry = tracked) {
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: jest
          .fn()
          .mockResolvedValueOnce(clash)
          .mockResolvedValue({ ...clash }),
        // The full clash list, then nothing more for the grown span to reach.
        find: jest.fn().mockResolvedValueOnce([clash]).mockResolvedValue([]),
      });
      const timeEntryPausesRepo = makeTimeEntryPausesRepo({
        find: jest.fn().mockResolvedValue([trackedBreak]),
      });
      const data = makeDataSource();
      const audit = makeAuditLogService();
      const service = makeService({
        membershipsRepo: adminMemberships(),
        timeEntriesRepo,
        timeEntryPausesRepo,
        dataSource: data.dataSource,
        auditLogService: audit.auditLogService,
      });
      return { service, ...data, ...audit };
    }

    const manualOverTracked = {
      startedAt: at('09:00').toISOString(),
      endedAt: at('10:15').toISOString(),
    };

    it('names the overlapping entries and offers a merge when refusing', async () => {
      const { service } = setup();

      const error = (await service
        .createManual('org-1', 'user-1', 'project-1', manualOverTracked)
        .catch((caught: unknown) => caught)) as ConflictException;

      expect(error).toBeInstanceOf(ConflictException);
      expect(error.message).toContain('overlap');
      expect(error.getResponse()).toMatchObject({
        canMerge: true,
        overlaps: [
          {
            id: 'entry-tracked',
            projectName: 'Website',
            startedAt: at('10:00'),
            endedAt: at('11:00'),
          },
        ],
      });
    });

    it('does not offer a merge when an overlapping entry is still running', async () => {
      const { service } = setup({ ...tracked, endedAt: null });

      const error = (await service
        .createManual('org-1', 'user-1', 'project-1', manualOverTracked)
        .catch((caught: unknown) => caught)) as ConflictException;

      expect(error.getResponse()).toMatchObject({ canMerge: false });
    });

    it('merges added time into the tracked entry, counting shared time once', async () => {
      const { service, update, managerSave, remove, record } = setup();

      await service.createManual('org-1', 'user-1', 'project-1', {
        ...manualOverTracked,
        merge: true,
      });

      // The tracked row survives, stretched over both, on the chosen project.
      expect(update).toHaveBeenCalledWith(
        TimeEntry,
        { id: 'entry-tracked' },
        {
          startedAt: at('09:00'),
          endedAt: at('11:00'),
          projectId: 'project-1',
          taskId: null,
        },
      );
      // The old pauses go; the only gap nobody worked is the 10:20 break.
      const deletedTargets = (remove.mock.calls as [unknown][]).map(
        ([target]) => target,
      );
      expect(deletedTargets).toContain(TimeEntryPause);
      const pausesSaved = managerSave.mock.calls
        .map(([saved]) => saved as unknown as Partial<TimeEntryPause>)
        .filter((saved) => 'pausedAt' in saved);
      expect(pausesSaved).toEqual([
        expect.objectContaining({
          timeEntryId: 'entry-tracked',
          pausedAt: at('10:20'),
          resumedAt: at('10:30'),
        }),
      ]);
      // 09:00–10:20 plus 10:30–11:00 worked now, against 50 minutes before.
      const call = record.mock.calls[0] as [
        unknown,
        { action: string; metadata: Record<string, unknown> },
      ];
      expect(call[1].action).toBe('time_entry.merged');
      expect(call[1].metadata).toMatchObject({
        timeEntryId: 'entry-tracked',
        mergedTimeEntryIds: [],
        addedSeconds: 60 * 60,
        origin: 'add',
      });
    });

    it('keeps the reported-late tag of an entry merged into', async () => {
      const { service, update } = setup({
        ...tracked,
        reportedLateSeconds: 7200,
      });

      await service.createManual('org-1', 'user-1', 'project-1', {
        ...manualOverTracked,
        merge: true,
      });

      expect(update).toHaveBeenCalledWith(
        TimeEntry,
        { id: 'entry-tracked' },
        expect.objectContaining({ reportedLateSeconds: 7200 }),
      );
    });

    it('refuses to merge into an entry that is still running', async () => {
      const { service } = setup({ ...tracked, endedAt: null });

      await expect(
        service.createManual('org-1', 'user-1', 'project-1', {
          ...manualOverTracked,
          merge: true,
        }),
      ).rejects.toThrow(/still running/);
    });

    it('merges an edited entry and deletes the pieces that are not kept', async () => {
      // A manual entry edited to run over the tracked one: the tracked row
      // survives and the manual one goes.
      const manualEntry = {
        id: 'entry-manual',
        membershipId: 'm-admin',
        projectId: 'project-1',
        taskId: null,
        startedAt: at('08:00'),
        endedAt: at('09:00'),
        source: TimeEntrySource.MANUAL,
        deviceId: null,
      } as TimeEntry;
      const timeEntriesRepo = makeTimeEntriesRepo({
        findOne: jest
          .fn()
          .mockResolvedValueOnce(manualEntry)
          .mockResolvedValueOnce(tracked)
          .mockResolvedValue({ ...tracked }),
        find: jest.fn().mockResolvedValueOnce([tracked]).mockResolvedValue([]),
      });
      const data = makeDataSource();
      const service = makeService({
        membershipsRepo: adminMemberships(),
        timeEntriesRepo,
        dataSource: data.dataSource,
      });

      await service.update('org-1', 'admin-1', 'entry-manual', {
        endedAt: at('10:30').toISOString(),
        merge: true,
      });

      const deleted = data.remove.mock.calls.find(
        ([target]) => target === TimeEntry,
      ) as [unknown, { id: FindOperator<string[]> }];
      expect(deleted[1].id.value).toEqual(['entry-manual']);
      expect(data.update).toHaveBeenCalledWith(
        TimeEntry,
        { id: 'entry-tracked' },
        expect.objectContaining({
          startedAt: at('08:00'),
          endedAt: at('11:00'),
        }),
      );
    });
  });

  describe('cutRange', () => {
    const at = (hhmm: string) => new Date(`2026-01-01T${hhmm}:00.000Z`);
    const entry = {
      id: 'entry-done',
      membershipId: 'm-other',
      projectId: 'project-1',
      taskId: 'task-9',
      startedAt: at('09:00'),
      endedAt: at('17:00'),
      source: TimeEntrySource.AGENT,
      deviceId: 'device-1',
    } as TimeEntry;

    function setup(
      overrides: { entry?: Partial<TimeEntry>; requireReason?: boolean } = {},
    ) {
      const data = makeDataSource();
      let pieces = 0;
      data.managerSave.mockImplementation((input: Partial<TimeEntry>) =>
        Promise.resolve({
          id: input.id ?? `piece-${++pieces}`,
          ...input,
        } as TimeEntry),
      );
      const audit = makeAuditLogService();
      const cleanup = makeCaptureCleanup();
      const service = makeService({
        timeEntriesRepo: makeTimeEntriesRepo({
          findOne: jest
            .fn()
            .mockResolvedValue({ ...entry, ...overrides.entry }),
        }),
        organisationsRepo: makeOrganisationsRepo(
          'UTC',
          'off',
          overrides.requireReason ?? false,
        ),
        membershipsRepo: makeMembershipsRepo({
          findOne: jest.fn().mockResolvedValue({
            id: 'm-admin',
            role: MembershipRole.ADMIN,
            timesheetModifyTime: 'add_edit',
          }),
        }),
        dataSource: data.dataSource,
        auditLogService: audit.auditLogService,
        captureCleanup: cleanup.captureCleanup,
      });
      return { service, ...data, ...audit, ...cleanup };
    }

    const spans = (entries: { startedAt: Date; endedAt: Date | null }[]) =>
      entries.map((piece) => [
        piece.startedAt.toISOString().slice(11, 16),
        piece.endedAt?.toISOString().slice(11, 16),
      ]);

    it("gives the stop's location to whichever piece still ends at the tapped stop (ADR-0042)", async () => {
      const { service, managerSave } = setup({
        entry: { stopLatitude: 4, stopLongitude: 5, stopAccuracyMeters: 6 },
      });

      await service.cutRange('org-1', 'admin-1', 'entry-done', {
        from: at('12:00').toISOString(),
        to: at('13:00').toISOString(),
        mode: 'split',
      });

      // The last save of each row is how it was left.
      const rows = new Map<string, Partial<TimeEntry>>();
      for (const [row] of managerSave.mock.calls as [Partial<TimeEntry>][]) {
        rows.set(row.id ?? `new-${rows.size}`, { ...row });
      }
      const pieces = [...rows.values()];
      const endsAtStop = pieces.filter(
        (piece) => piece.endedAt?.getTime() === at('17:00').getTime(),
      );
      expect(endsAtStop).toHaveLength(1);
      expect(endsAtStop[0].stopLatitude).toBe(4);
      for (const piece of pieces) {
        if (piece !== endsAtStop[0]) {
          expect(piece.stopLatitude ?? null).toBeNull();
        }
      }
    });

    it('removes the range and keeps the time either side as two entries', async () => {
      const { service, remove, pruneUncovered, record } = setup();

      const { entries } = await service.cutRange(
        'org-1',
        'admin-1',
        'entry-done',
        {
          from: at('12:00').toISOString(),
          to: at('13:00').toISOString(),
          mode: 'remove',
        },
      );

      expect(spans(entries)).toEqual([
        ['09:00', '12:00'],
        ['13:00', '17:00'],
      ]);
      expect(entries[0].id).toBe('entry-done');
      expect(remove).toHaveBeenCalledWith(TimeEntry, { id: 'piece-2' });
      expect(pruneUncovered).toHaveBeenCalledWith(
        expect.anything(),
        'm-other',
        {
          from: at('12:00'),
          to: at('13:00'),
        },
      );
      const call = record.mock.calls[0] as [
        unknown,
        { action: string; metadata: Record<string, unknown> },
      ];
      expect(call[1].action).toBe('time_entry.range_removed');
      expect(call[1].metadata).toMatchObject({
        startedAt: at('12:00'),
        endedAt: at('13:00'),
        membershipId: 'm-other',
      });
    });

    it('splits into three entries, keeping the range as its own', async () => {
      const { service, remove, pruneUncovered, record } = setup();

      const { entries } = await service.cutRange(
        'org-1',
        'admin-1',
        'entry-done',
        {
          from: at('12:00').toISOString(),
          to: at('13:00').toISOString(),
          mode: 'split',
        },
      );

      expect(spans(entries)).toEqual([
        ['09:00', '12:00'],
        ['12:00', '13:00'],
        ['13:00', '17:00'],
      ]);
      expect(remove).not.toHaveBeenCalled();
      expect(pruneUncovered).not.toHaveBeenCalled();
      const call = record.mock.calls[0] as [unknown, { action: string }];
      expect(call[1].action).toBe('time_entry.split');
    });

    it('leaves one entry when the removed range starts at the entry start', async () => {
      const { service, remove } = setup();

      const { entries } = await service.cutRange(
        'org-1',
        'admin-1',
        'entry-done',
        {
          from: at('09:00').toISOString(),
          to: at('10:00').toISOString(),
          mode: 'remove',
        },
      );

      expect(spans(entries)).toEqual([['10:00', '17:00']]);
      expect(remove).toHaveBeenCalledWith(TimeEntry, { id: 'entry-done' });
    });

    it.each([
      ['covers the whole entry', '09:00', '17:00', /whole entry/],
      [
        'falls outside the entry',
        '08:00',
        '10:00',
        /between the start and end/,
      ],
      ['ends before it starts', '13:00', '12:00', /end after it starts/],
    ])('refuses a range that %s', async (_case, from, to, message) => {
      const { service } = setup();

      await expect(
        service.cutRange('org-1', 'admin-1', 'entry-done', {
          from: at(from).toISOString(),
          to: at(to).toISOString(),
          mode: 'remove',
        }),
      ).rejects.toThrow(message);
    });

    it('refuses an entry that is still running', async () => {
      const { service } = setup({ entry: { endedAt: null } });

      await expect(
        service.cutRange('org-1', 'admin-1', 'entry-done', {
          from: at('12:00').toISOString(),
          to: at('13:00').toISOString(),
          mode: 'remove',
        }),
      ).rejects.toThrow(/not stopped/);
    });

    it('needs a reason to remove time when the organisation requires one', async () => {
      const { service } = setup({ requireReason: true });

      await expect(
        service.cutRange('org-1', 'admin-1', 'entry-done', {
          from: at('12:00').toISOString(),
          to: at('13:00').toISOString(),
          mode: 'remove',
        }),
      ).rejects.toThrow(/reason/);
    });
  });
});
