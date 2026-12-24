import { ForbiddenException, NotFoundException } from '@nestjs/common';
import type { DataSource, Repository } from 'typeorm';
import type { Membership } from '../../../database/entities/membership.entity';
import type { Organisation } from '../../../database/entities/organisation.entity';
import type { SmartAlertFlag } from '../../../database/entities/smart-alert-flag.entity';
import type { SmartAlertNotificationFlag } from '../../../database/entities/smart-alert-notification-flag.entity';
import type { SmartAlertNotification } from '../../../database/entities/smart-alert-notification.entity';
import { SmartAlertNotificationsService } from '../smart-alert-notifications.service';

const HOUR = 3600;
const READER = { id: 'reader', organisationId: 'org-1', userId: 'user-1' };

const flag = (
  id: string,
  membershipId: string,
  overrides: Partial<SmartAlertFlag> = {},
): SmartAlertFlag =>
  ({
    id,
    organisationId: 'org-1',
    membershipId,
    alert: 'under_hours',
    period: 'daily',
    periodStart: '2026-12-21',
    expectedSeconds: 8 * HOUR,
    workedSeconds: 5 * HOUR,
    details: null,
    ...overrides,
  }) as SmartAlertFlag;

const notification = (
  id: string,
  overrides: Partial<SmartAlertNotification> = {},
): SmartAlertNotification =>
  ({
    id,
    organisationId: 'org-1',
    membershipId: 'reader',
    dayKey: '2026-12-21',
    readAt: null,
    createdAt: new Date('2026-12-22T04:00:00Z'),
    ...overrides,
  }) as SmartAlertNotification;

function makeService({
  reader = READER,
  rows = [notification('n1')],
  unread = 1,
  links = [
    { notificationId: 'n1', flagId: 'f1' },
    {
      notificationId: 'n1',
      flagId: 'f2',
      viewedAt: new Date('2026-12-22T09:00:00Z'),
    },
    { notificationId: 'n1', flagId: 'f3' },
  ],
  flags = [
    flag('f1', 'p1'),
    flag('f2', 'p1', { period: 'weekly', periodStart: '2026-12-14' }),
    flag('f3', 'p2', {
      alert: 'non_work',
      expectedSeconds: null,
      workedSeconds: null,
      details: { nonWorkSeconds: 100 * 60, trackedSeconds: 450 * 60, top: [] },
    }),
  ],
} = {}) {
  const listQuery = {
    conditions: [] as { sql: string; params?: Record<string, unknown> }[],
    order: [] as [string, string][],
  };
  const builder = {
    where: (sql: string, params?: Record<string, unknown>) => {
      listQuery.conditions.push({ sql, params });
      return builder;
    },
    andWhere: (sql: string, params?: Record<string, unknown>) => {
      listQuery.conditions.push({ sql, params });
      return builder;
    },
    orderBy: (column: string, direction: string) => {
      listQuery.order.push([column, direction]);
      return builder;
    },
    addOrderBy: (column: string, direction: string) => {
      listQuery.order.push([column, direction]);
      return builder;
    },
    take: () => builder,
    getMany: () => Promise.resolve(rows),
  };
  const notifications = {
    createQueryBuilder: () => builder,
    find: jest.fn().mockResolvedValue(rows),
    findOne: jest
      .fn<Promise<SmartAlertNotification | null>, [{ where: { id: string } }]>()
      .mockImplementation(({ where }) =>
        Promise.resolve(rows.find((row) => row.id === where.id) ?? null),
      ),
    count: jest.fn().mockResolvedValue(unread),
    update: jest
      .fn<Promise<void>, [Record<string, unknown>, { readAt: Date }]>()
      .mockResolvedValue(undefined),
  };
  const notificationFlags = {
    find: jest.fn().mockResolvedValue(links),
    update: jest
      .fn<Promise<void>, [Record<string, unknown>, { viewedAt: Date | null }]>()
      .mockResolvedValue(undefined),
  };
  const memberships = {
    findOne: jest.fn().mockResolvedValue(reader),
    find: jest.fn().mockResolvedValue([
      {
        id: 'p1',
        user: { name: 'User 1', email: 'u1@example.com' },
        teamMemberships: [
          { team: { name: 'Zulu' } },
          { team: { name: 'Alpha' } },
        ],
      },
      { id: 'p2', user: { name: null, email: 'u2@example.com' } },
    ]),
  };
  const service = new SmartAlertNotificationsService(
    notifications as unknown as Repository<SmartAlertNotification>,
    notificationFlags as unknown as Repository<SmartAlertNotificationFlag>,
    {
      find: jest.fn().mockResolvedValue(flags),
    } as unknown as Repository<SmartAlertFlag>,
    memberships as unknown as Repository<Membership>,
    {
      findOneOrFail: jest.fn().mockResolvedValue({ publicId: 7 }),
    } as unknown as Repository<Organisation>,
    {} as DataSource,
  );
  return { service, notifications, notificationFlags, listQuery };
}

describe('SmartAlertNotificationsService', () => {
  it("lists the reader's mornings with counts per alert", async () => {
    const { service } = makeService();

    expect(await service.listOwn('org-1', 'user-1', 5)).toEqual({
      unreadCount: 1,
      items: [
        {
          id: 'n1',
          dayKey: '2026-12-21',
          weekStartKey: '2026-12-14',
          people: 2,
          counts: { under_hours: 1, over_hours: 0, non_work: 1 },
          readAt: null,
          createdAt: '2026-12-22T04:00:00.000Z',
        },
      ],
    });
  });

  it('only lists the caller’s own notifications, not cleared ones', async () => {
    const { service, listQuery } = makeService();

    await service.listOwn('org-1', 'user-1', 5);

    expect(listQuery.conditions).toEqual([
      {
        sql: 'notification.organisationId = :organisationId',
        params: { organisationId: 'org-1' },
      },
      {
        sql: 'notification.membershipId = :membershipId',
        params: { membershipId: 'reader' },
      },
      { sql: 'notification.clearedAt IS NULL', params: undefined },
    ]);
  });

  it('puts unread notifications on top, newest day first', async () => {
    const { service, listQuery } = makeService();

    await service.listOwn('org-1', 'user-1', 5);

    expect(listQuery.order).toEqual([
      ['notification.readAt IS NULL', 'DESC'],
      ['notification.dayKey', 'DESC'],
      ['notification.createdAt', 'DESC'],
    ]);
  });

  it('opens a morning as lines with in-app links', async () => {
    const { service } = makeService();

    const detail = await service.getOwn('org-1', 'user-1', 'n1');

    expect(detail.lines).toEqual([
      {
        flagId: 'f1',
        viewedAt: null,
        alert: 'under_hours',
        period: 'daily',
        periodStart: '2026-12-21',
        name: 'User 1',
        teamNames: ['Alpha', 'Zulu'],
        workedSeconds: 5 * HOUR,
        expectedSeconds: 8 * HOUR,
        details: null,
        gapSeconds: 3 * HOUR,
        path: '/organisations/7/time_entries?member=p1&date=2026-12-21',
        timesheetPath:
          '/organisations/7/time_entries?member=p1&date=2026-12-21',
      },
      expect.objectContaining({
        period: 'weekly',
        name: 'User 1',
        viewedAt: '2026-12-22T09:00:00.000Z',
      }),
      expect.objectContaining({
        alert: 'non_work',
        name: 'u2@example.com',
        gapSeconds: 100 * 60,
        path: '/organisations/7/reports/apps-and-urls?membershipId=p2&date=2026-12-21',
        // The button always opens their Timesheet, even for non-work.
        timesheetPath:
          '/organisations/7/time_entries?member=p2&date=2026-12-21',
      }),
    ]);
  });

  it("treats someone else's notification as not found", async () => {
    const { service } = makeService({ rows: [] });

    await expect(service.getOwn('org-1', 'user-1', 'n1')).rejects.toThrow(
      NotFoundException,
    );
  });

  it('refuses anyone without an active membership', async () => {
    const { service } = makeService({ reader: null });

    await expect(service.listOwn('org-1', 'user-1', 5)).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('marks one read, once', async () => {
    const { service, notifications } = makeService();

    await service.markRead('org-1', 'user-1', 'n1');

    expect(notifications.update.mock.calls[0][0]).toEqual({ id: 'n1' });
    expect(notifications.update.mock.calls[0][1].readAt).toBeInstanceOf(Date);
  });

  it('leaves one already read alone', async () => {
    const { service, notifications } = makeService({
      rows: [notification('n1', { readAt: new Date() })],
    });

    await service.markRead('org-1', 'user-1', 'n1');

    expect(notifications.update).not.toHaveBeenCalled();
  });

  it('clears the bell by hiding everything, counted as read', async () => {
    const { service, notifications } = makeService();

    await service.clearAll('org-1', 'user-1');

    const [[readWhere, read], [clearWhere, cleared]] =
      notifications.update.mock.calls;
    expect(readWhere).toMatchObject({ membershipId: 'reader' });
    expect(read.readAt).toBeInstanceOf(Date);
    expect(clearWhere).toMatchObject({ membershipId: 'reader' });
    expect((cleared as { clearedAt?: Date }).clearedAt).toBeInstanceOf(Date);
  });

  it('leaves out people the reader deleted', async () => {
    const { service } = makeService({
      links: [
        { notificationId: 'n1', flagId: 'f1' },
        { notificationId: 'n1', flagId: 'f2', removedAt: new Date() },
      ] as never,
    });

    const detail = await service.getOwn('org-1', 'user-1', 'n1');

    expect(detail.lines.map((line) => line.flagId)).toEqual(['f1']);
  });

  it('marks people read, leaving ones already read as they were', async () => {
    const { service, notificationFlags } = makeService();

    await service.markLines('org-1', 'user-1', 'n1', ['f1', 'f2'], true);

    const [where, change] = notificationFlags.update.mock.calls[0];
    expect(where).toMatchObject({
      notificationId: 'n1',
      viewedAt: expect.anything() as unknown,
    });
    expect(change.viewedAt).toBeInstanceOf(Date);
  });

  it('marks people unread', async () => {
    const { service, notificationFlags } = makeService();

    await service.markLines('org-1', 'user-1', 'n1', ['f1'], false);

    expect(notificationFlags.update.mock.calls[0][1]).toEqual({
      viewedAt: null,
    });
  });

  it('deletes people from the reader’s own notification only', async () => {
    const { service, notificationFlags } = makeService();

    await service.removeLines('org-1', 'user-1', 'n1', ['f1']);

    const [where, change] = notificationFlags.update.mock
      .calls[0] as unknown as [Record<string, unknown>, { removedAt: Date }];
    expect(where).toMatchObject({ notificationId: 'n1' });
    expect(change.removedAt).toBeInstanceOf(Date);
  });

  it("won't change lines on someone else's notification", async () => {
    const { service, notificationFlags } = makeService({ rows: [] });

    await expect(
      service.removeLines('org-1', 'user-1', 'n1', ['f1']),
    ).rejects.toThrow(NotFoundException);
    expect(notificationFlags.update).not.toHaveBeenCalled();
  });
});
