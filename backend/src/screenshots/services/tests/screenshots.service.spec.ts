import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Repository } from 'typeorm';
import { Membership } from '../../../database/entities/membership.entity';
import { MembershipRole } from '../../../database/entities/membership-role.enum';
import { Screenshot } from '../../../database/entities/screenshot.entity';
import type { OrganisationsService } from '../../../organisations/services/organisations.service';
import type { TimeEntriesService } from '../../../time-entries/services/time-entries.service';
import type { SamplePeriod } from '../../screenshot-slots.util';
import type { ScreenshotStorageService } from '../screenshot-storage.service';
import { ScreenshotsService } from '../screenshots.service';

type FakeCoveringEntry = {
  id: string;
  projectId: string;
  startedAt: Date;
  endedAt: Date | null;
};

describe('ScreenshotsService', () => {
  function makeScreenshotsRepo(rows: Screenshot[] = []) {
    const save = jest.fn().mockResolvedValue(undefined);
    const find = jest.fn().mockResolvedValue(rows);
    const deleteFn = jest.fn().mockResolvedValue(undefined);
    const findOne = jest.fn().mockResolvedValue(rows[0] ?? null);
    const repo = {
      create: jest.fn((data: unknown) => data),
      save,
      find,
      findOne,
      delete: deleteFn,
    } as unknown as Repository<Screenshot>;
    return { repo, save, find, findOne, delete: deleteFn };
  }

  function makeMembershipsRepo(
    overrides: Partial<Repository<Membership>> = {},
  ) {
    return {
      findOne: jest.fn(),
      ...overrides,
    } as unknown as Repository<Membership>;
  }

  function makeOrganisationsService(
    overrides: Partial<OrganisationsService> = {},
  ) {
    return {
      getCaptureSettings: jest.fn().mockResolvedValue({
        windowTrackingEnabled: false,
        activityTrackingEnabled: true,
        screenshotsEnabled: true,
        screenshotFrequencySeconds: 600,
        screenshotRetentionDays: 30,
      }),
      // UTC, so these tests' fixed timestamps still describe the day they
      // always did — the day bounds are the organisation's now, not the
      // server's (see `resolveDay`).
      getWeekCalendar: jest
        .fn()
        .mockResolvedValue({ weekStartsOn: 'monday', timezone: 'UTC' }),
      membersCanDeleteScreenshots: jest.fn().mockResolvedValue(false),
      mayViewOwnActivity: jest.fn().mockResolvedValue(true),
      ...overrides,
    } as unknown as OrganisationsService;
  }

  function makeStorage(overrides: Partial<ScreenshotStorageService> = {}) {
    const buildStorageKey = jest.fn(
      (organisationId: string, deviceId: string, capturedAt: Date) =>
        `screenshots/${organisationId}/${deviceId}/${capturedAt.getTime()}-uuid.jpg`,
    );
    const createUploadUrl = jest
      .fn()
      .mockResolvedValue('https://upload.example/put');
    const createViewUrl = jest
      .fn()
      .mockResolvedValue('https://view.example/get');
    const deleteObjects = jest.fn().mockResolvedValue(undefined);
    const storage = {
      buildStorageKey,
      createUploadUrl,
      createViewUrl,
      deleteObjects,
      ...overrides,
    } as unknown as ScreenshotStorageService;
    return {
      storage,
      buildStorageKey,
      createUploadUrl,
      createViewUrl,
      deleteObjects,
    };
  }

  const ALL_DAY: FakeCoveringEntry = {
    id: 'entry-day',
    projectId: 'project-day',
    startedAt: new Date('2026-09-08T00:00:00.000Z'),
    endedAt: new Date('2026-09-09T00:00:00.000Z'),
  };

  function makeTimeEntriesService(
    coveringEntries: FakeCoveringEntry[] = [ALL_DAY],
  ) {
    return {
      listCoveringWindow: jest.fn().mockResolvedValue(coveringEntries),
    } as unknown as TimeEntriesService;
  }

  describe('getSlotsForMembership — the 10-minute view', () => {
    const DAY = '2026-03-10';
    /** Tracked 06:00–12:00 UTC, so six hours have work in them. */
    const SIX_HOURS = {
      start: Date.parse('2026-03-10T06:00:00.000Z'),
      end: Date.parse('2026-03-10T12:00:00.000Z'),
      projectId: 'project-1',
    };

    function makeSlotsService(
      find = jest.fn().mockResolvedValue([]),
      samples: SamplePeriod[] = [],
    ) {
      const timeEntriesService = {
        listCoveringWindow: jest.fn().mockResolvedValue([]),
        trackedDay: jest
          .fn()
          .mockResolvedValue({ intervals: [SIX_HOURS], samples }),
      } as unknown as TimeEntriesService;

      const service = new ScreenshotsService(
        {
          ...makeScreenshotsRepo().repo,
          find,
        } as unknown as Repository<Screenshot>,
        makeMembershipsRepo({
          findOne: jest
            .fn()
            .mockResolvedValue({ id: 'membership-1', userId: 'user-1' }),
        }),
        makeOrganisationsService(),
        makeStorage().storage,
        timeEntriesService,
      );
      return { service, find };
    }

    it('shows each slot its share of the counts, and the day their total', async () => {
      const { service } = makeSlotsService(jest.fn().mockResolvedValue([]), [
        // 11:03-11:13: seven tenths falls in the 11:00 slot, three in 11:10.
        {
          periodStart: new Date('2026-03-10T11:03:00.000Z'),
          periodEnd: new Date('2026-03-10T11:13:00.000Z'),
          activePercentage: 60,
          inputCounts: {
            keystrokes: 100,
            mouseClicks: 10,
            mouseMovement: 1000,
          },
        },
        // Counted on a machine that couldn't: not available, not zero.
        {
          periodStart: new Date('2026-03-10T11:30:00.000Z'),
          periodEnd: new Date('2026-03-10T11:40:00.000Z'),
          activePercentage: 40,
          inputCounts: null,
        },
      ]);

      const day = await service.getSlotsForMembership(
        'org-1',
        'user-1',
        'membership-1',
        DAY,
        {},
        { page: 1, pageSize: 1 },
      );

      const slots = day.hours[0].slots;
      expect(slots.map((slot) => slot.inputCounts)).toEqual([
        { keystrokes: 70, mouseClicks: 7, mouseMovement: 700 },
        { keystrokes: 30, mouseClicks: 3, mouseMovement: 300 },
        null,
        null,
        null,
        null,
      ]);
      expect(slots[3].activePercentage).toBe(40);
      expect(day.inputCounts).toEqual({
        keystrokes: 100,
        mouseClicks: 10,
        mouseMovement: 1000,
      });
    });

    // Page one should be the work somebody just did, not their breakfast.
    it('serves the newest hours first', async () => {
      const { service } = makeSlotsService();

      const day = await service.getSlotsForMembership(
        'org-1',
        'user-1',
        'membership-1',
        DAY,
        {},
        { page: 1, pageSize: 2 },
      );

      expect(day.totalHours).toBe(6);
      expect(day.hours.map((hour) => hour.start)).toEqual([
        '2026-03-10T11:00:00.000Z',
        '2026-03-10T10:00:00.000Z',
      ]);
    });

    it('serves the oldest hours on the last page', async () => {
      const { service } = makeSlotsService();

      const day = await service.getSlotsForMembership(
        'org-1',
        'user-1',
        'membership-1',
        DAY,
        {},
        { page: 3, pageSize: 2 },
      );

      expect(day.hours.map((hour) => hour.start)).toEqual([
        '2026-03-10T07:00:00.000Z',
        '2026-03-10T06:00:00.000Z',
      ]);
    });

    // A link to a moment (an Unusual activity instance) opens on it, not on
    // whatever the day's newest hours happen to be.
    it('serves the page holding a focused instant', async () => {
      const { service } = makeSlotsService();

      const day = await service.getSlotsForMembership(
        'org-1',
        'user-1',
        'membership-1',
        DAY,
        {},
        { pageSize: 2, focusAt: new Date('2026-03-10T07:20:00.000Z') },
      );

      expect(day.page).toBe(3);
      expect(day.hours.map((hour) => hour.start)).toContain(
        '2026-03-10T07:00:00.000Z',
      );
    });

    it('lets an explicit page win over a focused instant', async () => {
      const { service } = makeSlotsService();

      const day = await service.getSlotsForMembership(
        'org-1',
        'user-1',
        'membership-1',
        DAY,
        {},
        {
          page: 1,
          pageSize: 2,
          focusAt: new Date('2026-03-10T07:20:00.000Z'),
        },
      );

      expect(day.page).toBe(1);
    });

    it('serves page 1 when the focused instant has no tracked time', async () => {
      const { service } = makeSlotsService();

      const day = await service.getSlotsForMembership(
        'org-1',
        'user-1',
        'membership-1',
        DAY,
        {},
        { pageSize: 2, focusAt: new Date('2026-03-10T20:00:00.000Z') },
      );

      expect(day.page).toBe(1);
    });

    // Slots stay chronological inside an hour — six cells reading right to
    // left would help nobody.
    it('keeps slots chronological within an hour', async () => {
      const { service } = makeSlotsService();

      const day = await service.getSlotsForMembership(
        'org-1',
        'user-1',
        'membership-1',
        DAY,
        {},
        { page: 1, pageSize: 1 },
      );

      expect(day.hours[0].slots.map((slot) => slot.start)).toEqual([
        '2026-03-10T11:00:00.000Z',
        '2026-03-10T11:10:00.000Z',
        '2026-03-10T11:20:00.000Z',
        '2026-03-10T11:30:00.000Z',
        '2026-03-10T11:40:00.000Z',
        '2026-03-10T11:50:00.000Z',
      ]);
    });

    // The whole point of paging: a day can hold several hundred
    // screenshots, and reading every one to show an hour's worth was the
    // cost this exists to avoid.
    it('reads screenshots for the served hours only, not the whole day', async () => {
      const { service, find } = makeSlotsService();

      await service.getSlotsForMembership(
        'org-1',
        'user-1',
        'membership-1',
        DAY,
        {},
        { page: 1, pageSize: 1 },
      );

      expect(find).toHaveBeenCalledTimes(1);
      const calls = find.mock.calls as { where: { capturedAt: unknown } }[][];
      const where = calls[0][0].where;
      // FindOperator for Between(11:00, 12:00) — the served hour, not the day.
      expect(JSON.stringify(where.capturedAt)).toContain(
        '2026-03-10T11:00:00.000Z',
      );
      expect(JSON.stringify(where.capturedAt)).not.toContain(
        '2026-03-10T00:00:00.000Z',
      );
    });

    // The summary describes the day; paging must not move it.
    it('reports the whole day worked time whatever page is served', async () => {
      const { service } = makeSlotsService();

      const first = await service.getSlotsForMembership(
        'org-1',
        'user-1',
        'membership-1',
        DAY,
        {},
        { page: 1, pageSize: 1 },
      );
      const last = await service.getSlotsForMembership(
        'org-1',
        'user-1',
        'membership-1',
        DAY,
        {},
        { page: 6, pageSize: 1 },
      );

      expect(first.workedSeconds).toBe(6 * 3600);
      expect(last.workedSeconds).toBe(first.workedSeconds);
    });
  });

  describe('requestUploadUrl', () => {
    it('builds a storage key namespaced by org and device, and returns a presigned PUT URL', async () => {
      const { storage, buildStorageKey } = makeStorage();
      const service = new ScreenshotsService(
        makeScreenshotsRepo().repo,
        makeMembershipsRepo(),
        makeOrganisationsService(),
        storage,
        makeTimeEntriesService(),
      );

      const result = await service.requestUploadUrl(
        'org-1',
        'device-1',
        '2026-09-08T12:00:00.000Z',
      );

      expect(buildStorageKey).toHaveBeenCalledWith(
        'org-1',
        'device-1',
        new Date('2026-09-08T12:00:00.000Z'),
      );
      expect(result).toEqual({
        uploadUrl: 'https://upload.example/put',
        storageKey: `screenshots/org-1/device-1/${new Date('2026-09-08T12:00:00.000Z').getTime()}-uuid.jpg`,
      });
    });
  });

  describe('recordScreenshot', () => {
    it('rejects a storage key not issued to this device', async () => {
      const service = new ScreenshotsService(
        makeScreenshotsRepo().repo,
        makeMembershipsRepo(),
        makeOrganisationsService(),
        makeStorage().storage,
        makeTimeEntriesService(),
      );

      await expect(
        service.recordScreenshot(
          'org-1',
          'user-1',
          'device-1',
          'screenshots/org-1/some-other-device/123-uuid.jpg',
          '2026-09-08T12:00:00.000Z',
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('throws when the caller has no active membership in the organisation', async () => {
      const service = new ScreenshotsService(
        makeScreenshotsRepo().repo,
        makeMembershipsRepo({ findOne: jest.fn().mockResolvedValue(null) }),
        makeOrganisationsService(),
        makeStorage().storage,
        makeTimeEntriesService(),
      );

      await expect(
        service.recordScreenshot(
          'org-1',
          'user-1',
          'device-1',
          'screenshots/org-1/device-1/123-uuid.jpg',
          '2026-09-08T12:00:00.000Z',
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('saves a row with keptUntil computed from the org’s retention setting', async () => {
      const findOne = jest.fn().mockResolvedValue({ id: 'membership-1' });
      const { repo, save } = makeScreenshotsRepo();
      const service = new ScreenshotsService(
        repo,
        makeMembershipsRepo({ findOne }),
        makeOrganisationsService({
          getCaptureSettings: jest.fn().mockResolvedValue({
            windowTrackingEnabled: false,
            screenshotsEnabled: true,
            screenshotFrequencySeconds: 600,
            screenshotRetentionDays: 30,
          }),
        }),
        makeStorage().storage,
        makeTimeEntriesService(),
      );

      await service.recordScreenshot(
        'org-1',
        'user-1',
        'device-1',
        'screenshots/org-1/device-1/123-uuid.jpg',
        '2026-01-01T00:00:00.000Z',
      );

      expect(save).toHaveBeenCalledWith(
        expect.objectContaining({
          organisationId: 'org-1',
          membershipId: 'membership-1',
          deviceId: 'device-1',
          storageKey: 'screenshots/org-1/device-1/123-uuid.jpg',
          capturedAt: new Date('2026-01-01T00:00:00.000Z'),
          keptUntil: new Date('2026-01-31T00:00:00.000Z'),
        }),
      );
    });

    it('keeps the first record when the device sends the same capture again under a new key', async () => {
      const findOne = jest.fn().mockResolvedValue({ id: 'membership-1' });
      const {
        repo,
        save,
        findOne: findScreenshot,
      } = makeScreenshotsRepo([{ id: 'screenshot-1' } as Screenshot]);
      const service = new ScreenshotsService(
        repo,
        makeMembershipsRepo({ findOne }),
        makeOrganisationsService(),
        makeStorage().storage,
        makeTimeEntriesService(),
      );

      await service.recordScreenshot(
        'org-1',
        'user-1',
        'device-1',
        'screenshots/org-1/device-1/456-retry.jpg',
        '2026-01-01T00:00:00.000Z',
      );

      expect(findScreenshot).toHaveBeenCalledWith({
        where: {
          organisationId: 'org-1',
          membershipId: 'membership-1',
          deviceId: 'device-1',
          capturedAt: new Date('2026-01-01T00:00:00.000Z'),
        },
        select: { id: true },
      });
      expect(save).not.toHaveBeenCalled();
    });
  });

  describe('getMyScreenshots', () => {
    it("resolves the caller's own membership and returns presigned view URLs", async () => {
      const findOne = jest.fn().mockResolvedValue({ id: 'membership-1' });
      const row = {
        id: 'screenshot-1',
        capturedAt: new Date('2026-09-08T12:00:00.000Z'),
        storageKey: 'screenshots/org-1/device-1/123-uuid.jpg',
      } as Screenshot;
      const { repo } = makeScreenshotsRepo([row]);
      const { storage, createViewUrl } = makeStorage();
      const service = new ScreenshotsService(
        repo,
        makeMembershipsRepo({ findOne }),
        makeOrganisationsService(),
        storage,
        makeTimeEntriesService(),
      );

      const result = await service.getMyScreenshots(
        'org-1',
        'user-1',
        '2026-09-08',
      );

      expect(result).toEqual({
        items: [
          {
            id: 'screenshot-1',
            capturedAt: '2026-09-08T12:00:00.000Z',
            url: 'https://view.example/get',
            projectId: 'project-day',
          },
        ],
        total: 1,
        page: 1,
        pageSize: 8,
      });
      expect(createViewUrl).toHaveBeenCalledWith(
        'screenshots/org-1/device-1/123-uuid.jpg',
      );
    });

    it("reads the day from the organisation's midnight, not UTC's", async () => {
      const listCoveringWindow = jest.fn().mockResolvedValue([]);
      const service = new ScreenshotsService(
        makeScreenshotsRepo().repo,
        makeMembershipsRepo({
          findOne: jest.fn().mockResolvedValue({ id: 'membership-1' }),
        }),
        makeOrganisationsService({
          getWeekCalendar: jest.fn().mockResolvedValue({
            weekStartsOn: 'monday',
            timezone: 'Africa/Nairobi',
          }),
        }),
        makeStorage().storage,
        { listCoveringWindow } as unknown as TimeEntriesService,
      );

      await service.getMyScreenshots('org-1', 'user-1', '2026-11-02');

      expect(listCoveringWindow).toHaveBeenCalledWith(
        'org-1',
        'membership-1',
        new Date('2026-11-01T21:00:00.000Z'),
        new Date('2026-11-02T21:00:00.000Z'),
      );
    });

    it('attributes a screenshot to whichever project covered its capturedAt', async () => {
      const findOne = jest.fn().mockResolvedValue({ id: 'membership-1' });
      const row = {
        id: 'screenshot-1',
        capturedAt: new Date('2026-09-08T12:00:00.000Z'),
        storageKey: 'screenshots/org-1/device-1/123-uuid.jpg',
      } as Screenshot;
      const { repo } = makeScreenshotsRepo([row]);
      const coveringEntries: FakeCoveringEntry[] = [
        {
          id: 'te-1',
          projectId: 'project-1',
          startedAt: new Date('2026-09-08T11:00:00.000Z'),
          endedAt: new Date('2026-09-08T13:00:00.000Z'),
        },
      ];
      const service = new ScreenshotsService(
        repo,
        makeMembershipsRepo({ findOne }),
        makeOrganisationsService(),
        makeStorage().storage,
        makeTimeEntriesService(coveringEntries),
      );

      const result = await service.getMyScreenshots(
        'org-1',
        'user-1',
        '2026-09-08',
      );

      expect(result.items[0].projectId).toBe('project-1');
    });

    it('filters to a given project, excluding screenshots outside its covering entries', async () => {
      const findOne = jest.fn().mockResolvedValue({ id: 'membership-1' });
      const covered = {
        id: 'screenshot-1',
        capturedAt: new Date('2026-09-08T12:00:00.000Z'),
        storageKey: 'screenshots/org-1/device-1/a.jpg',
      } as Screenshot;
      const uncovered = {
        id: 'screenshot-2',
        capturedAt: new Date('2026-09-08T15:00:00.000Z'),
        storageKey: 'screenshots/org-1/device-1/b.jpg',
      } as Screenshot;
      const { repo } = makeScreenshotsRepo([covered, uncovered]);
      const coveringEntries: FakeCoveringEntry[] = [
        {
          id: 'te-1',
          projectId: 'project-1',
          startedAt: new Date('2026-09-08T11:00:00.000Z'),
          endedAt: new Date('2026-09-08T13:00:00.000Z'),
        },
      ];
      const service = new ScreenshotsService(
        repo,
        makeMembershipsRepo({ findOne }),
        makeOrganisationsService(),
        makeStorage().storage,
        makeTimeEntriesService(coveringEntries),
      );

      const result = await service.getMyScreenshots(
        'org-1',
        'user-1',
        '2026-09-08',
        {
          projectId: 'project-1',
        },
      );

      expect(result.items).toHaveLength(1);
      expect(result.items[0].id).toBe('screenshot-1');
      expect(result.total).toBe(1);
    });

    // Screenshots outside every entry are dropped rather than labelled
    // "untracked", so widening an entry brings them back on the next read.
    it('omits a screenshot no entry covers', async () => {
      const findOne = jest.fn().mockResolvedValue({ id: 'membership-1' });
      const covered = {
        id: 'screenshot-1',
        capturedAt: new Date('2026-09-08T12:00:00.000Z'),
        storageKey: 'screenshots/org-1/device-1/a.jpg',
      } as Screenshot;
      const uncovered = {
        id: 'screenshot-2',
        capturedAt: new Date('2026-09-08T15:00:00.000Z'),
        storageKey: 'screenshots/org-1/device-1/b.jpg',
      } as Screenshot;
      const { repo } = makeScreenshotsRepo([covered, uncovered]);
      const coveringEntries: FakeCoveringEntry[] = [
        {
          id: 'te-1',
          projectId: 'project-1',
          startedAt: new Date('2026-09-08T11:00:00.000Z'),
          endedAt: new Date('2026-09-08T13:00:00.000Z'),
        },
      ];
      const service = new ScreenshotsService(
        repo,
        makeMembershipsRepo({ findOne }),
        makeOrganisationsService(),
        makeStorage().storage,
        makeTimeEntriesService(coveringEntries),
      );

      const result = await service.getMyScreenshots(
        'org-1',
        'user-1',
        '2026-09-08',
      );

      expect(result.items).toHaveLength(1);
      expect(result.items[0].id).toBe('screenshot-1');
      expect(result.total).toBe(1);
    });

    it('rejects a malformed date', async () => {
      const findOne = jest.fn().mockResolvedValue({ id: 'membership-1' });
      const service = new ScreenshotsService(
        makeScreenshotsRepo().repo,
        makeMembershipsRepo({ findOne }),
        makeOrganisationsService(),
        makeStorage().storage,
        makeTimeEntriesService(),
      );

      await expect(
        service.getMyScreenshots('org-1', 'user-1', 'not-a-date'),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('pagination', () => {
    /** `count` rows a minute apart from 09:00, all inside ALL_DAY. */
    function rowsFrom(count: number): Screenshot[] {
      return Array.from(
        { length: count },
        (_, i) =>
          ({
            id: `screenshot-${i + 1}`,
            capturedAt: new Date(Date.UTC(2026, 8, 8, 9, i)),
            storageKey: `screenshots/org-1/device-1/${i + 1}.jpg`,
          }) as Screenshot,
      );
    }

    function makeService(
      rows: Screenshot[],
      coveringEntries: FakeCoveringEntry[] = [ALL_DAY],
    ) {
      const findOne = jest.fn().mockResolvedValue({ id: 'membership-1' });
      const screenshotsRepo = makeScreenshotsRepo(rows);
      const storageMocks = makeStorage();
      const service = new ScreenshotsService(
        screenshotsRepo.repo,
        makeMembershipsRepo({ findOne }),
        makeOrganisationsService(),
        storageMocks.storage,
        makeTimeEntriesService(coveringEntries),
      );
      return { service, find: screenshotsRepo.find, ...storageMocks };
    }

    const ids = (page: { items: { id: string }[] }) =>
      page.items.map((item) => item.id);

    it('serves the first 8 by default, but counts the whole day', async () => {
      const { service } = makeService(rowsFrom(20));

      const result = await service.getMyScreenshots(
        'org-1',
        'user-1',
        '2026-09-08',
      );

      expect(ids(result)).toEqual([
        'screenshot-1',
        'screenshot-2',
        'screenshot-3',
        'screenshot-4',
        'screenshot-5',
        'screenshot-6',
        'screenshot-7',
        'screenshot-8',
      ]);
      expect(result.total).toBe(20);
      expect(result.page).toBe(1);
      expect(result.pageSize).toBe(8);
    });

    it('serves the requested page, with a short last page', async () => {
      const { service } = makeService(rowsFrom(20));

      const second = await service.getMyScreenshots(
        'org-1',
        'user-1',
        '2026-09-08',
        {},
        { page: 2 },
      );
      const third = await service.getMyScreenshots(
        'org-1',
        'user-1',
        '2026-09-08',
        {},
        { page: 3 },
      );

      expect(ids(second)[0]).toBe('screenshot-9');
      expect(second.items).toHaveLength(8);
      expect(ids(third)).toEqual([
        'screenshot-17',
        'screenshot-18',
        'screenshot-19',
        'screenshot-20',
      ]);
    });

    // The point of paging: a day of captures costs eight signatures, not
    // one per screenshot.
    it('signs a view URL only for the page it serves', async () => {
      const { service, createViewUrl } = makeService(rowsFrom(20));

      await service.getMyScreenshots(
        'org-1',
        'user-1',
        '2026-09-08',
        {},
        { page: 3 },
      );

      expect(createViewUrl).toHaveBeenCalledTimes(4);
      expect(createViewUrl).toHaveBeenCalledWith(
        'screenshots/org-1/device-1/17.jpg',
      );
    });

    // Deleting everything on the last page leaves the gallery asking for
    // a page that no longer exists — it gets the new last page instead
    // of an empty grid with screenshots still on earlier pages.
    it('serves the last page when asked for one past the end', async () => {
      const { service } = makeService(rowsFrom(10));

      const result = await service.getMyScreenshots(
        'org-1',
        'user-1',
        '2026-09-08',
        {},
        { page: 5 },
      );

      expect(result.page).toBe(2);
      expect(ids(result)).toEqual(['screenshot-9', 'screenshot-10']);
    });

    it('serves page 1 of nothing for an empty day', async () => {
      const { service } = makeService([]);

      const result = await service.getMyScreenshots(
        'org-1',
        'user-1',
        '2026-09-08',
        {},
        { page: 3 },
      );

      expect(result).toEqual({ items: [], total: 0, page: 1, pageSize: 8 });
    });

    it('honours a custom page size', async () => {
      const { service } = makeService(rowsFrom(10));

      const result = await service.getMyScreenshots(
        'org-1',
        'user-1',
        '2026-09-08',
        {},
        { page: 2, pageSize: 3 },
      );

      expect(ids(result)).toEqual([
        'screenshot-4',
        'screenshot-5',
        'screenshot-6',
      ]);
      expect(result.pageSize).toBe(3);
    });

    // Pages are cut after the coverage and project filters, so a page is
    // never short just because hidden screenshots fell inside it, and the
    // total matches what the gallery can actually show.
    it('pages and counts only what the filters let through', async () => {
      const rows = rowsFrom(20);
      const firstTenMinutes: FakeCoveringEntry = {
        id: 'te-1',
        projectId: 'project-1',
        startedAt: new Date(Date.UTC(2026, 8, 8, 9, 0)),
        endedAt: new Date(Date.UTC(2026, 8, 8, 9, 9, 30)),
      };
      const rest: FakeCoveringEntry = {
        id: 'te-2',
        projectId: 'project-2',
        startedAt: new Date(Date.UTC(2026, 8, 8, 9, 9, 30)),
        endedAt: new Date(Date.UTC(2026, 8, 8, 9, 15, 30)),
      };
      const { service } = makeService(rows, [firstTenMinutes, rest]);

      const result = await service.getMyScreenshots(
        'org-1',
        'user-1',
        '2026-09-08',
        { projectId: 'project-2' },
        { page: 1 },
      );

      // 09:10–09:15 is project-2; 09:16 onwards nothing covers.
      expect(result.total).toBe(6);
      expect(ids(result)).toEqual([
        'screenshot-11',
        'screenshot-12',
        'screenshot-13',
        'screenshot-14',
        'screenshot-15',
        'screenshot-16',
      ]);
    });

    it('asks the database for oldest first by default, newest first on request', async () => {
      const { service, find } = makeService([]);

      await service.getMyScreenshots('org-1', 'user-1', '2026-09-08');
      await service.getMyScreenshots(
        'org-1',
        'user-1',
        '2026-09-08',
        {},
        { newestFirst: true },
      );

      expect(find).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ order: { capturedAt: 'ASC' } }),
      );
      expect(find).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ order: { capturedAt: 'DESC' } }),
      );
    });

    it('loads only the columns paging needs, not whole rows', async () => {
      const { service, find } = makeService([]);

      await service.getMyScreenshots('org-1', 'user-1', '2026-09-08');

      expect(find).toHaveBeenCalledWith(
        expect.objectContaining({
          select: { id: true, capturedAt: true, storageKey: true },
        }),
      );
    });
  });

  describe('getLatestScreenshotsForMembership', () => {
    const TODAY = new Date().toISOString().slice(0, 10);
    const ALL_TODAY: FakeCoveringEntry = {
      id: 'entry-today',
      projectId: 'project-today',
      startedAt: new Date(`${TODAY}T00:00:00.000Z`),
      endedAt: new Date(`${TODAY}T23:59:59.999Z`),
    };

    /** Newest first, as the query returns them: `count` rows a minute
     * apart going back from 12:00 today. */
    function newestRows(count: number, from = 0): Screenshot[] {
      return Array.from(
        { length: count },
        (_, i) =>
          ({
            id: `screenshot-${from + i + 1}`,
            capturedAt: new Date(
              Date.parse(`${TODAY}T12:00:00.000Z`) - (from + i) * 60_000,
            ),
            storageKey: `screenshots/org-1/device-1/${from + i + 1}.jpg`,
          }) as Screenshot,
      );
    }

    function makeService(
      batches: Screenshot[][],
      coveringEntries: FakeCoveringEntry[] = [ALL_TODAY],
      caller: Partial<Membership> = {
        id: 'caller-1',
        role: MembershipRole.ADMIN,
        teamMemberships: [],
      },
    ) {
      const findOne = jest
        .fn()
        .mockResolvedValueOnce(caller)
        .mockResolvedValueOnce({
          id: 'target-1',
          role: MembershipRole.MEMBER,
          teamMemberships: [{ teamId: 'team-1', isManager: false }],
        });
      const screenshotsRepo = makeScreenshotsRepo();
      for (const batch of batches) {
        screenshotsRepo.find.mockResolvedValueOnce(batch);
      }
      screenshotsRepo.find.mockResolvedValue([]);
      const storageMocks = makeStorage();
      const service = new ScreenshotsService(
        screenshotsRepo.repo,
        makeMembershipsRepo({ findOne }),
        makeOrganisationsService(),
        storageMocks.storage,
        makeTimeEntriesService(coveringEntries),
      );
      return { service, find: screenshotsRepo.find, ...storageMocks };
    }

    it('returns the newest few, newest first, signing only those', async () => {
      const { service, createViewUrl } = makeService([newestRows(6)]);

      const result = await service.getLatestScreenshotsForMembership(
        'org-1',
        'admin-user',
        'target-1',
        3,
      );

      expect(result.map((item) => item.id)).toEqual([
        'screenshot-1',
        'screenshot-2',
        'screenshot-3',
      ]);
      expect(result[0].projectId).toBe('project-today');
      expect(createViewUrl).toHaveBeenCalledTimes(3);
    });

    // The point of it: a preview of three never loads the whole day.
    it('reads one small newest-first batch, not the whole day', async () => {
      const { service, find } = makeService([newestRows(6)]);

      await service.getLatestScreenshotsForMembership(
        'org-1',
        'admin-user',
        'target-1',
        3,
      );

      expect(find).toHaveBeenCalledTimes(1);
      expect(find).toHaveBeenCalledWith(
        expect.objectContaining({
          order: { capturedAt: 'DESC' },
          skip: 0,
          take: 6,
          select: { id: true, capturedAt: true, storageKey: true },
        }),
      );
    });

    it('reads further back when the newest ones are not covered by an entry', async () => {
      // Only 11:54 and earlier are covered, so the first batch (12:00 to
      // 11:55) yields nothing and the second supplies all three.
      const coveredEarlier: FakeCoveringEntry = {
        id: 'te-1',
        projectId: 'project-1',
        startedAt: new Date(`${TODAY}T00:00:00.000Z`),
        endedAt: new Date(`${TODAY}T11:54:30.000Z`),
      };
      const { service, find } = makeService(
        [newestRows(6), newestRows(6, 6)],
        [coveredEarlier],
      );

      const result = await service.getLatestScreenshotsForMembership(
        'org-1',
        'admin-user',
        'target-1',
        3,
      );

      expect(result.map((item) => item.id)).toEqual([
        'screenshot-7',
        'screenshot-8',
        'screenshot-9',
      ]);
      expect(find).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ skip: 6, take: 6 }),
      );
    });

    it('stops once the day runs out, returning what it found', async () => {
      const { service, find } = makeService([newestRows(2)]);

      const result = await service.getLatestScreenshotsForMembership(
        'org-1',
        'admin-user',
        'target-1',
        3,
      );

      expect(result).toHaveLength(2);
      expect(find).toHaveBeenCalledTimes(1);
    });

    it('applies the same visibility rule as the full listing', async () => {
      const { service, find } = makeService([newestRows(3)], [ALL_TODAY], {
        id: 'caller-1',
        role: MembershipRole.MANAGER,
        teamMemberships: [],
      });

      await expect(
        service.getLatestScreenshotsForMembership(
          'org-1',
          'manager-user',
          'target-1',
          3,
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(find).not.toHaveBeenCalled();
    });
  });

  describe('getScreenshotsForMembership', () => {
    it('allows an admin to view any membership', async () => {
      const findOne = jest
        .fn()
        .mockResolvedValueOnce({
          id: 'caller-1',
          role: MembershipRole.ADMIN,
          teamMemberships: [],
        })
        .mockResolvedValueOnce({
          id: 'target-1',
          role: MembershipRole.MEMBER,
          teamMemberships: [],
        });
      const service = new ScreenshotsService(
        makeScreenshotsRepo().repo,
        makeMembershipsRepo({ findOne }),
        makeOrganisationsService(),
        makeStorage().storage,
        makeTimeEntriesService(),
      );

      await expect(
        service.getScreenshotsForMembership(
          'org-1',
          'admin-user',
          'target-1',
          '2026-09-08',
        ),
      ).resolves.toEqual({ items: [], total: 0, page: 1, pageSize: 8 });
    });

    it("rejects a manager viewing someone outside their team's scope", async () => {
      const findOne = jest
        .fn()
        .mockResolvedValueOnce({
          id: 'caller-1',
          role: MembershipRole.MANAGER,
          teamMemberships: [],
        })
        .mockResolvedValueOnce({
          id: 'target-1',
          role: MembershipRole.MEMBER,
          teamMemberships: [{ teamId: 'team-1', isManager: false }],
        });
      const service = new ScreenshotsService(
        makeScreenshotsRepo().repo,
        makeMembershipsRepo({ findOne }),
        makeOrganisationsService(),
        makeStorage().storage,
        makeTimeEntriesService(),
      );

      await expect(
        service.getScreenshotsForMembership(
          'org-1',
          'manager-user',
          'target-1',
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('throws when either membership cannot be found', async () => {
      const findOne = jest.fn().mockResolvedValue(null);
      const service = new ScreenshotsService(
        makeScreenshotsRepo().repo,
        makeMembershipsRepo({ findOne }),
        makeOrganisationsService(),
        makeStorage().storage,
        makeTimeEntriesService(),
      );

      await expect(
        service.getScreenshotsForMembership('org-1', 'user-1', 'missing'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('deleteScreenshot', () => {
    const OWNED = {
      id: 'screenshot-1',
      membershipId: 'membership-owner',
      storageKey: 'screenshots/org-1/device-1/a.jpg',
    } as Screenshot;

    function makeService(
      caller: Partial<Membership>,
      organisationAllows: boolean,
      row: Screenshot | null = OWNED,
    ) {
      const { repo, delete: deleteFn } = makeScreenshotsRepo(row ? [row] : []);
      const { storage, deleteObjects } = makeStorage();
      const service = new ScreenshotsService(
        repo,
        makeMembershipsRepo({ findOne: jest.fn().mockResolvedValue(caller) }),
        makeOrganisationsService({
          membersCanDeleteScreenshots: jest
            .fn()
            .mockResolvedValue(organisationAllows),
        }),
        storage,
        makeTimeEntriesService(),
      );
      return { service, delete: deleteFn, deleteObjects };
    }

    it("lets an admin delete anyone's, whatever the organisation allows", async () => {
      const {
        service,
        delete: deleteFn,
        deleteObjects,
      } = makeService(
        { id: 'membership-admin', role: MembershipRole.ADMIN },
        false,
      );

      await service.deleteScreenshot('org-1', 'user-1', 'screenshot-1');

      expect(deleteFn).toHaveBeenCalledWith({ id: 'screenshot-1' });
      expect(deleteObjects).toHaveBeenCalledWith([OWNED.storageKey]);
    });

    it('lets a member delete their own once the organisation allows it', async () => {
      const { service, delete: deleteFn } = makeService(
        {
          id: 'membership-owner',
          role: MembershipRole.MEMBER,
          canDeleteScreenshots: null,
        },
        true,
      );

      await service.deleteScreenshot('org-1', 'user-1', 'screenshot-1');

      expect(deleteFn).toHaveBeenCalled();
    });

    it('refuses a member their own while the organisation does not allow it', async () => {
      const { service, delete: deleteFn } = makeService(
        {
          id: 'membership-owner',
          role: MembershipRole.MEMBER,
          canDeleteScreenshots: null,
        },
        false,
      );

      await expect(
        service.deleteScreenshot('org-1', 'user-1', 'screenshot-1'),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(deleteFn).not.toHaveBeenCalled();
    });

    it("refuses someone else's screenshot even where deleting is allowed", async () => {
      const { service, delete: deleteFn } = makeService(
        {
          id: 'membership-other',
          role: MembershipRole.MEMBER,
          canDeleteScreenshots: true,
        },
        true,
      );

      await expect(
        service.deleteScreenshot('org-1', 'user-1', 'screenshot-1'),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(deleteFn).not.toHaveBeenCalled();
    });

    it("lets a member's own override beat an organisation that forbids it", async () => {
      const { service, delete: deleteFn } = makeService(
        {
          id: 'membership-owner',
          role: MembershipRole.MEMBER,
          canDeleteScreenshots: true,
        },
        false,
      );

      await service.deleteScreenshot('org-1', 'user-1', 'screenshot-1');

      expect(deleteFn).toHaveBeenCalled();
    });

    it('throws when the screenshot is not in this organisation', async () => {
      const { service } = makeService(
        { id: 'membership-admin', role: MembershipRole.ADMIN },
        true,
        null,
      );

      await expect(
        service.deleteScreenshot('org-1', 'user-1', 'missing'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('deleteExpired', () => {
    function expiredRow(n: number): Screenshot {
      return {
        id: `screenshot-${n}`,
        storageKey: `screenshots/org-1/device-1/${n}.jpg`,
        keptUntil: new Date(Date.UTC(2026, 0, 1, 0, 0, n)),
      } as Screenshot;
    }

    /** Hands out `batches` one `getMany` at a time, then nothing. */
    function makeExpiredRepo(batches: Screenshot[][]) {
      const queries: { andWhere: jest.Mock }[] = [];
      const deleteFn = jest.fn().mockResolvedValue(undefined);
      let next = 0;
      const repo = {
        createQueryBuilder: jest.fn(() => {
          const query = {
            select: jest.fn().mockReturnThis(),
            where: jest.fn().mockReturnThis(),
            andWhere: jest.fn().mockReturnThis(),
            orderBy: jest.fn().mockReturnThis(),
            addOrderBy: jest.fn().mockReturnThis(),
            limit: jest.fn().mockReturnThis(),
            getMany: jest.fn(() => Promise.resolve(batches[next++] ?? [])),
          };
          queries.push(query);
          return query;
        }),
        delete: deleteFn,
      } as unknown as Repository<Screenshot>;
      return { repo, delete: deleteFn, queries };
    }

    function serviceWith(
      repo: Repository<Screenshot>,
      deleteObjects: jest.Mock,
    ) {
      return new ScreenshotsService(
        repo,
        makeMembershipsRepo(),
        makeOrganisationsService(),
        makeStorage({
          deleteObjects,
        }).storage,
        makeTimeEntriesService(),
      );
    }

    it('does nothing when there are no expired screenshots', async () => {
      const { repo } = makeExpiredRepo([]);
      const deleteObjects = jest.fn().mockResolvedValue([]);

      await serviceWith(repo, deleteObjects).deleteExpired();

      expect(deleteObjects).not.toHaveBeenCalled();
    });

    it('keeps going batch after batch until the backlog is cleared', async () => {
      const { repo, delete: deleteFn } = makeExpiredRepo([
        [expiredRow(1), expiredRow(2)],
        [expiredRow(3)],
      ]);
      const deleteObjects = jest.fn().mockResolvedValue([]);

      const result = await serviceWith(repo, deleteObjects).deleteExpired();

      expect(result).toEqual({ deleted: 3, failed: 0 });
      expect(deleteObjects).toHaveBeenCalledTimes(2);
      expect(deleteFn).toHaveBeenCalledTimes(2);
    });

    it('reads each batch after the last one, never from the top again', async () => {
      const { repo, queries } = makeExpiredRepo([
        [expiredRow(1), expiredRow(2)],
        [],
      ]);

      await serviceWith(repo, jest.fn().mockResolvedValue([])).deleteExpired();

      expect(queries[0].andWhere).not.toHaveBeenCalled();
      expect(queries[1].andWhere).toHaveBeenCalledWith(
        '(screenshot.keptUntil, screenshot.id) > (:cursorKeptUntil, :cursorId)',
        {
          cursorKeptUntil: expiredRow(2).keptUntil,
          cursorId: 'screenshot-2',
        },
      );
    });

    it('keeps the row of a screenshot whose stored object could not be deleted', async () => {
      const { repo, delete: deleteFn } = makeExpiredRepo([
        [expiredRow(1), expiredRow(2), expiredRow(3)],
      ]);
      const deleteObjects = jest
        .fn()
        .mockResolvedValue([expiredRow(2).storageKey]);

      const result = await serviceWith(repo, deleteObjects).deleteExpired();

      expect(result).toEqual({ deleted: 2, failed: 1 });
      const [{ id }] = deleteFn.mock.calls[0] as [{ id: { value: string[] } }];
      expect(id.value).toEqual(['screenshot-1', 'screenshot-3']);
    });

    it('stops when the store refuses a whole batch', async () => {
      const { repo, delete: deleteFn } = makeExpiredRepo([
        [expiredRow(1)],
        [expiredRow(2)],
      ]);
      const deleteObjects = jest
        .fn()
        .mockImplementation((keys: string[]) => Promise.resolve(keys));

      const result = await serviceWith(repo, deleteObjects).deleteExpired();

      expect(result).toEqual({ deleted: 0, failed: 1 });
      expect(deleteObjects).toHaveBeenCalledTimes(1);
      expect(deleteFn).not.toHaveBeenCalled();
    });

    it('stops once its time budget is spent, leaving the rest for the next run', async () => {
      const { repo } = makeExpiredRepo([
        [expiredRow(1)],
        [expiredRow(2)],
        [expiredRow(3)],
      ]);
      let clock = 0;
      jest.spyOn(Date, 'now').mockImplementation(() => clock);
      const deleteObjects = jest.fn(() => {
        clock += 600;
        return Promise.resolve([]);
      });

      const result = await serviceWith(repo, deleteObjects).deleteExpired(1000);

      expect(result).toEqual({ deleted: 2, failed: 0 });
      jest.restoreAllMocks();
    });
  });
});
