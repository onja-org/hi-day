import type { DataSource, Repository } from 'typeorm';
import { MembershipRole } from '../../../database/entities/membership-role.enum';
import type { Membership } from '../../../database/entities/membership.entity';
import type { Organisation } from '../../../database/entities/organisation.entity';
import type { SmartAlertCheck } from '../../../database/entities/smart-alert-check.entity';
import type { WorkClassificationService } from '../../../work-classification/services/work-classification.service';
import type { NonCoreItem } from '../../../work-classification/work-classification.util';
import {
  DEFAULT_SMART_ALERT_SETTINGS,
  type SmartAlertSettings,
} from '../../smart-alerts.util';
import { NonWorkCheckService } from '../non-work-check.service';
import type { SmartAlertsService } from '../smart-alerts.service';

const MIN = 60;

// Tuesday 2026-12-22, 06:30 UTC: Monday 2026-12-21 is due.
const NOW = new Date('2026-12-22T06:30:00Z');
const JOINED = new Date('2026-12-01T00:00:00Z');

const NON_WORK_ON: SmartAlertSettings = {
  ...DEFAULT_SMART_ALERT_SETTINGS,
  nonWork: {
    enabled: true,
    mode: 'minutes',
    minutes: 60,
    percent: 20,
    teamIds: null,
  },
};

const TOP: NonCoreItem[] = [
  { kind: 'site', name: 'youtube.com', seconds: 48 * MIN },
  { kind: 'site', name: 'facebook.com', seconds: 30 * MIN },
  { kind: 'app', name: 'Steam', seconds: 22 * MIN },
  { kind: 'app', name: 'Spotify', seconds: 5 * MIN },
];

function membership(overrides: Partial<Membership> = {}): Membership {
  return {
    id: 'm-1',
    userId: 'u-1',
    role: MembershipRole.MEMBER,
    createdAt: JOINED,
    appUrlTracking: null,
    teamMemberships: [],
    ...overrides,
  } as Membership;
}

function makeService({
  settings = NON_WORK_ON,
  members = [membership()],
  nonCoreSeconds = 105 * MIN,
  alreadyChecked = false,
  organisationSettings = { timezone: 'UTC' },
}: {
  settings?: SmartAlertSettings;
  members?: Membership[];
  nonCoreSeconds?: number;
  alreadyChecked?: boolean;
  organisationSettings?: Record<string, unknown>;
} = {}) {
  const inserted: unknown[] = [];
  const queryBuilder = {
    insert: () => queryBuilder,
    into: () => queryBuilder,
    values: (values: unknown) => {
      inserted.push(values);
      return queryBuilder;
    },
    orIgnore: () => queryBuilder,
    execute: () => Promise.resolve(undefined),
  };
  const dataSource = {
    transaction: (run: (manager: unknown) => Promise<void>) =>
      run({ createQueryBuilder: () => queryBuilder }),
  };
  const nonCoreForMember = jest.fn().mockResolvedValue({
    split: {
      coreSeconds: 300 * MIN,
      nonCoreSeconds,
      unclassifiedSeconds: 45 * MIN,
    },
    nonCoreItems: TOP,
  });
  const settingsFor = jest
    .fn<Promise<SmartAlertSettings>, [string, Date]>()
    .mockResolvedValue(settings);

  const service = new NonWorkCheckService(
    { find: jest.fn() } as unknown as Repository<Organisation>,
    {
      find: jest.fn().mockResolvedValue(members),
    } as unknown as Repository<Membership>,
    {
      exists: jest.fn().mockResolvedValue(alreadyChecked),
    } as unknown as Repository<SmartAlertCheck>,
    dataSource as unknown as DataSource,
    { settingsFor } as unknown as SmartAlertsService,
    { nonCoreForMember } as unknown as WorkClassificationService,
  );
  const organisation = {
    id: 'org-1',
    settings: organisationSettings,
  } as unknown as Organisation;
  return { service, organisation, inserted, nonCoreForMember, settingsFor };
}

describe('NonWorkCheckService', () => {
  it("flags yesterday's non-work time with the top 3 apps and websites", async () => {
    const { service, organisation, inserted, nonCoreForMember } = makeService();

    const flags = await service.runOrganisation(organisation, NOW);

    expect(flags).toEqual([
      {
        organisationId: 'org-1',
        membershipId: 'm-1',
        alert: 'non_work',
        period: 'daily',
        periodStart: '2026-12-21',
        expectedSeconds: null,
        workedSeconds: null,
        details: {
          nonWorkSeconds: 105 * MIN,
          trackedSeconds: 450 * MIN,
          top: TOP.slice(0, 3),
        },
      },
    ]);
    expect(nonCoreForMember.mock.calls[0]).toEqual([
      'org-1',
      'm-1',
      new Date('2026-12-21T00:00:00Z'),
      new Date('2026-12-21T23:59:59.999Z'),
    ]);
    // The flag, then the "done" mark.
    expect(inserted).toHaveLength(2);
  });

  it('does not flag someone under the limit', async () => {
    const { service, organisation } = makeService({ nonCoreSeconds: 60 * MIN });

    expect(await service.runOrganisation(organisation, NOW)).toEqual([]);
  });

  it('skips people whose app and URL tracking is off', async () => {
    const { service, organisation, nonCoreForMember } = makeService({
      members: [
        membership({ id: 'own-off', appUrlTracking: 'off' }),
        membership({ id: 'org-default' }),
      ],
      organisationSettings: { timezone: 'UTC', appUrlTracking: 'off' },
    });

    expect(await service.runOrganisation(organisation, NOW)).toEqual([]);
    expect(nonCoreForMember).not.toHaveBeenCalled();
  });

  it("checks someone whose own tracking is on despite the organisation's", async () => {
    const { service, organisation } = makeService({
      members: [membership({ appUrlTracking: 'apps_urls' })],
      organisationSettings: { timezone: 'UTC', appUrlTracking: 'off' },
    });

    expect(await service.runOrganisation(organisation, NOW)).toHaveLength(1);
  });

  it('skips finance, people who joined partway, and people left out', async () => {
    const { service, organisation, nonCoreForMember } = makeService({
      settings: { ...NON_WORK_ON, excludedMembershipIds: ['left-out'] },
      members: [
        membership({ id: 'finance', role: MembershipRole.FINANCE }),
        membership({ id: 'new', createdAt: new Date('2026-12-21T10:00:00Z') }),
        membership({ id: 'left-out' }),
      ],
    });

    expect(await service.runOrganisation(organisation, NOW)).toEqual([]);
    expect(nonCoreForMember).not.toHaveBeenCalled();
  });

  it('skips a day already checked', async () => {
    const { service, organisation, settingsFor } = makeService({
      alreadyChecked: true,
    });

    expect(await service.runOrganisation(organisation, NOW)).toEqual([]);
    expect(settingsFor).not.toHaveBeenCalled();
  });

  it('marks the day checked without reading anyone while the alert is off', async () => {
    const { service, organisation, inserted, nonCoreForMember } = makeService({
      settings: DEFAULT_SMART_ALERT_SETTINGS,
    });

    expect(await service.runOrganisation(organisation, NOW)).toEqual([]);
    expect(nonCoreForMember).not.toHaveBeenCalled();
    expect(inserted).toHaveLength(1);
  });

  it('does nothing before the check hour', async () => {
    const { service, organisation, settingsFor } = makeService();

    await service.runOrganisation(
      organisation,
      new Date('2026-12-22T05:59:00Z'),
    );

    expect(settingsFor).not.toHaveBeenCalled();
  });
});
