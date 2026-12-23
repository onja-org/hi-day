import type { DataSource, Repository } from 'typeorm';
import { MembershipRole } from '../../../database/entities/membership-role.enum';
import type { Membership } from '../../../database/entities/membership.entity';
import type { Organisation } from '../../../database/entities/organisation.entity';
import type { SmartAlertCheck } from '../../../database/entities/smart-alert-check.entity';
import type { TimeEntriesService } from '../../../time-entries/services/time-entries.service';
import {
  DEFAULT_SMART_ALERT_SETTINGS,
  type SmartAlertSettings,
} from '../../smart-alerts.util';
import { HoursCheckService } from '../hours-check.service';
import type { SmartAlertsService } from '../smart-alerts.service';

const HOUR = 3600;

// Tuesday 2026-12-22, 06:30 UTC: Monday 2026-12-21 is due.
const NOW = new Date('2026-12-22T06:30:00Z');
const JOINED = new Date('2026-12-01T00:00:00Z');

const UNDER_DAILY: SmartAlertSettings = {
  ...DEFAULT_SMART_ALERT_SETTINGS,
  underHours: {
    enabled: true,
    periods: 'daily',
    toleranceMinutes: 60,
    teamIds: null,
  },
};

const entry = (startedAt: string, durationSeconds: number) => {
  const start = new Date(startedAt);
  return {
    id: startedAt,
    membershipId: 'm-1',
    projectId: null,
    projectName: null,
    startedAt: start,
    endedAt: new Date(start.getTime() + durationSeconds * 1000),
    pauses: [],
    durationSeconds,
    activePercentage: null,
    activityCoveredSeconds: null,
  };
};

function membership(overrides: Partial<Membership> = {}): Membership {
  return {
    id: 'm-1',
    userId: 'u-1',
    role: MembershipRole.MEMBER,
    createdAt: JOINED,
    expectedWorkDays: null,
    expectedDailyHours: null,
    expectedWeeklyHours: null,
    teamMemberships: [],
    ...overrides,
  } as Membership;
}

function makeService({
  settings = UNDER_DAILY,
  members = [membership()],
  entries = [entry('2026-12-21T09:00:00Z', 5 * HOUR)],
  alreadyChecked = false,
}: {
  settings?: SmartAlertSettings;
  members?: Membership[];
  entries?: ReturnType<typeof entry>[];
  alreadyChecked?: boolean;
} = {}) {
  const inserted: { table: unknown; values: unknown }[] = [];
  const queryBuilder = {
    insert: () => queryBuilder,
    into: (table: unknown) => {
      inserted.push({ table, values: undefined });
      return queryBuilder;
    },
    values: (values: unknown) => {
      inserted[inserted.length - 1].values = values;
      return queryBuilder;
    },
    orIgnore: () => queryBuilder,
    execute: () => Promise.resolve(undefined),
  };
  const dataSource = {
    transaction: (run: (manager: unknown) => Promise<void>) =>
      run({ createQueryBuilder: () => queryBuilder }),
  };
  const listAllInRange = jest.fn().mockResolvedValue(entries);
  const settingsFor = jest
    .fn<Promise<SmartAlertSettings>, [string, Date]>()
    .mockResolvedValue(settings);

  const service = new HoursCheckService(
    { find: jest.fn() } as unknown as Repository<Organisation>,
    {
      find: jest.fn().mockResolvedValue(members),
    } as unknown as Repository<Membership>,
    {
      exists: jest.fn().mockResolvedValue(alreadyChecked),
    } as unknown as Repository<SmartAlertCheck>,
    dataSource as unknown as DataSource,
    { settingsFor } as unknown as SmartAlertsService,
    { listAllInRange } as unknown as TimeEntriesService,
  );
  return { service, inserted, listAllInRange, settingsFor };
}

const organisation = {
  id: 'org-1',
  settings: { timezone: 'UTC' },
} as unknown as Organisation;

describe('HoursCheckService', () => {
  it('flags yesterday once the check hour has passed', async () => {
    const { service, inserted } = makeService();

    const flags = await service.runOrganisation(organisation, NOW);

    expect(flags).toEqual([
      {
        organisationId: 'org-1',
        membershipId: 'm-1',
        alert: 'under_hours',
        period: 'daily',
        periodStart: '2026-12-21',
        expectedSeconds: 8 * HOUR,
        workedSeconds: 5 * HOUR,
        details: null,
      },
    ]);
    // The flag, then the "done" mark.
    expect(inserted).toHaveLength(2);
  });

  it('checks the day with the settings in place when it began', async () => {
    const { service, settingsFor } = makeService();

    await service.runOrganisation(organisation, NOW);

    expect(settingsFor.mock.calls[0]).toEqual([
      'org-1',
      new Date('2026-12-21T00:00:00Z'),
    ]);
  });

  it('does nothing before the check hour', async () => {
    const { service, settingsFor } = makeService();

    await service.runOrganisation(
      organisation,
      new Date('2026-12-22T05:59:00Z'),
    );

    expect(settingsFor).not.toHaveBeenCalled();
  });

  it('skips a day already checked', async () => {
    const { service, settingsFor } = makeService({ alreadyChecked: true });

    expect(await service.runOrganisation(organisation, NOW)).toEqual([]);
    expect(settingsFor).not.toHaveBeenCalled();
  });

  it('counts time on two devices at once only once', async () => {
    const { service } = makeService({
      entries: [
        entry('2026-12-21T09:00:00Z', 5 * HOUR),
        entry('2026-12-21T09:00:00Z', 5 * HOUR),
      ],
    });

    const [flag] = await service.runOrganisation(organisation, NOW);

    expect(flag.workedSeconds).toBe(5 * HOUR);
  });

  it('judges a part-timer against their own daily hours', async () => {
    const { service } = makeService({
      members: [membership({ expectedDailyHours: '4.00' })],
      entries: [entry('2026-12-21T09:00:00Z', 3.5 * HOUR)],
    });

    expect(await service.runOrganisation(organisation, NOW)).toEqual([]);
  });

  it('never flags a day the person is not expected to work', async () => {
    const { service, listAllInRange } = makeService({
      members: [membership({ expectedWorkDays: [2, 3, 4, 5, 6] })],
    });

    expect(await service.runOrganisation(organisation, NOW)).toEqual([]);
    expect(listAllInRange).not.toHaveBeenCalled();
  });

  it('skips finance, people who joined partway, and people left out', async () => {
    const { service, listAllInRange } = makeService({
      settings: { ...UNDER_DAILY, excludedMembershipIds: ['left-out'] },
      members: [
        membership({ id: 'finance', role: MembershipRole.FINANCE }),
        membership({
          id: 'new',
          createdAt: new Date('2026-12-21T10:00:00Z'),
        }),
        membership({ id: 'left-out' }),
      ],
    });

    expect(await service.runOrganisation(organisation, NOW)).toEqual([]);
    expect(listAllInRange).not.toHaveBeenCalled();
  });

  it('marks the day checked even when every alert is off', async () => {
    const { service, inserted, listAllInRange } = makeService({
      settings: DEFAULT_SMART_ALERT_SETTINGS,
    });

    expect(await service.runOrganisation(organisation, NOW)).toEqual([]);
    expect(listAllInRange).not.toHaveBeenCalled();
    expect(inserted).toHaveLength(1);
  });

  it('skips the week for people with no weekly target', async () => {
    const weekly: SmartAlertSettings = {
      ...UNDER_DAILY,
      underHours: { ...UNDER_DAILY.underHours, periods: 'weekly' },
    };
    // Monday 2026-12-28 06:30: last week (21–27 Dec) is due.
    const { service, listAllInRange } = makeService({ settings: weekly });

    expect(
      await service.runOrganisation(
        organisation,
        new Date('2026-12-28T06:30:00Z'),
      ),
    ).toEqual([]);
    expect(listAllInRange).not.toHaveBeenCalled();
  });

  it("flags a week against the person's own weekly target", async () => {
    const weekly: SmartAlertSettings = {
      ...UNDER_DAILY,
      underHours: { ...UNDER_DAILY.underHours, periods: 'weekly' },
    };
    const { service } = makeService({
      settings: weekly,
      members: [membership({ expectedWeeklyHours: '20.00' })],
      entries: [entry('2026-12-22T09:00:00Z', 10 * HOUR)],
    });

    const flags = await service.runOrganisation(
      organisation,
      new Date('2026-12-28T06:30:00Z'),
    );

    expect(flags).toMatchObject([
      {
        period: 'weekly',
        periodStart: '2026-12-21',
        expectedSeconds: 20 * HOUR,
        workedSeconds: 10 * HOUR,
      },
    ]);
  });
});
