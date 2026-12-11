import { BadRequestException } from '@nestjs/common';
import { DataSource, Repository } from 'typeorm';
import { MembershipRole } from '../../../database/entities/membership-role.enum';
import { Membership } from '../../../database/entities/membership.entity';
import { MembershipsService } from '../../../members/services/memberships.service';
import { OrganisationsService } from '../../../organisations/services/organisations.service';
import {
  AppsUrlsReportQuery,
  AppsUrlsReportService,
} from '../apps-urls-report.service';

const ORG = 'org-1';

/** A large organisation: 150 members, 50 on each of 3 teams. */
const MEMBERS = Array.from({ length: 150 }, (_, index) => ({
  id: `m${index + 1}`,
  name: index === 0 ? null : `Member ${index + 1}`,
  email: `member${index + 1}@example.com`,
  teamIds: [`t${Math.floor(index / 50) + 1}`],
}));

type Caller = {
  role: MembershipRole;
  managesTeams?: string[];
};

function setup(
  caller: Caller = { role: MembershipRole.ADMIN },
  options: {
    appRows?: object[];
    siteRows?: object[];
    mayViewOwnActivity?: boolean;
  } = {},
) {
  const findOne = jest.fn().mockResolvedValue({
    id: 'm1',
    role: caller.role,
    user: { name: 'Ada', email: 'ada@example.com' },
    teamMemberships: (caller.managesTeams ?? []).map((teamId) => ({
      teamId,
      isManager: true,
    })),
  });
  const query = jest.fn((sql: string) =>
    Promise.resolve(
      sql.includes('"app_events"')
        ? (options.appRows ?? [])
        : (options.siteRows ?? []),
    ),
  );
  const listActiveForOrganisation = jest.fn().mockResolvedValue(MEMBERS);
  const getWeekCalendar = jest
    .fn()
    .mockResolvedValue({ timezone: 'Indian/Antananarivo' });
  const mayViewOwnActivity = jest
    .fn()
    .mockResolvedValue(options.mayViewOwnActivity ?? true);

  const service = new AppsUrlsReportService(
    { findOne } as unknown as Repository<Membership>,
    { query } as unknown as DataSource,
    { listActiveForOrganisation } as unknown as MembershipsService,
    {
      getWeekCalendar,
      mayViewOwnActivity,
    } as unknown as OrganisationsService,
  );
  return { service, query, listActiveForOrganisation, mayViewOwnActivity };
}

function allQuery(
  overrides: Partial<AppsUrlsReportQuery> = {},
): AppsUrlsReportQuery {
  return {
    from: '2026-11-08',
    to: '2026-12-08',
    scope: 'all',
    memberIds: [],
    teamIds: [],
    ...overrides,
  };
}

/** The members each query was asked for. */
function askedFor(query: jest.Mock): string[][] {
  return query.mock.calls.map(
    (call: unknown[]) => (call[1] as unknown[])[1] as string[],
  );
}

describe('AppsUrlsReportService', () => {
  describe('one load for the whole team and range', () => {
    it("loads 150 members' full month in one query for apps and one for sites", async () => {
      const { service, query } = setup();

      await service.build(ORG, 'u1', allQuery());

      expect(query).toHaveBeenCalledTimes(2);
      for (const members of askedFor(query)) {
        expect(members).toHaveLength(150);
      }
      const [, params] = query.mock.calls[0] as [string, unknown[]];
      expect(params[4]).toHaveLength(31);
    });

    it("cuts the days on the organisation's calendar", async () => {
      const { service, query } = setup();

      await service.build(
        ORG,
        'u1',
        allQuery({ from: '2026-12-01', to: '2026-12-02' }),
      );

      const [, params] = query.mock.calls[0] as [string, unknown[]];
      const [, , rangeStart, rangeEnd, keys, starts, ends] = params as [
        string,
        string[],
        Date,
        Date,
        string[],
        Date[],
        Date[],
      ];
      // Indian/Antananarivo is UTC+3.
      expect(keys).toEqual(['2026-12-01', '2026-12-02']);
      expect(starts.map((day) => day.toISOString())).toEqual([
        '2026-11-30T21:00:00.000Z',
        '2026-12-01T21:00:00.000Z',
      ]);
      expect(ends.map((day) => day.toISOString())).toEqual([
        '2026-12-01T21:00:00.000Z',
        '2026-12-02T21:00:00.000Z',
      ]);
      expect(rangeStart.toISOString()).toBe('2026-11-30T21:00:00.000Z');
      expect(rangeEnd.toISOString()).toBe('2026-12-02T21:00:00.000Z');
    });

    it('looks back far enough for an app run that began before the range', async () => {
      const { service, query } = setup();

      await service.build(
        ORG,
        'u1',
        allQuery({ from: '2026-12-01', to: '2026-12-01' }),
      );

      const appCall = query.mock.calls.find(([sql]) =>
        sql.includes('"app_events"'),
      ) as [string, unknown[]];
      // 59 samples of 5 seconds before the first day's midnight.
      expect((appCall[1][7] as Date).toISOString()).toBe(
        '2026-11-30T20:55:05.000Z',
      );
    });
  });

  describe('the range', () => {
    it('covers a full 31-day month', async () => {
      const { service } = setup();

      await expect(
        service.build(
          ORG,
          'u1',
          allQuery({ from: '2026-08-01', to: '2026-08-31' }),
        ),
      ).resolves.toEqual([]);
    });

    it('refuses 32 days, saying exactly what will work', async () => {
      const { service, query } = setup();

      const result = service.build(
        ORG,
        'u1',
        allQuery({ from: '2026-08-01', to: '2026-09-01' }),
      );

      await expect(result).rejects.toThrow(BadRequestException);
      await expect(result).rejects.toThrow(
        'Choose a date range of 31 days or fewer.',
      );
      expect(query).not.toHaveBeenCalled();
    });

    it('refuses a date that does not exist or a range the wrong way round', async () => {
      const { service } = setup();

      for (const range of [
        { from: '2026-02-30', to: '2026-03-01' },
        { from: '2026-12-08', to: '2026-12-01' },
        { from: '8 Dec', to: '2026-12-09' },
      ]) {
        await expect(service.build(ORG, 'u1', allQuery(range))).rejects.toThrow(
          BadRequestException,
        );
      }
    });
  });

  describe('whose activity', () => {
    it("only asks for a team's members when filtered to that team", async () => {
      const { service, query } = setup();

      await service.build(ORG, 'u1', allQuery({ teamIds: ['t2'] }));

      for (const members of askedFor(query)) {
        expect(members).toEqual(MEMBERS.slice(50, 100).map(({ id }) => id));
      }
    });

    it('only asks for the chosen members', async () => {
      const { service, query } = setup();

      await service.build(ORG, 'u1', allQuery({ memberIds: ['m3', 'm120'] }));

      for (const members of askedFor(query)) {
        expect(members).toEqual(['m3', 'm120']);
      }
    });

    it('applies the member and team filters together', async () => {
      const { service, query } = setup();

      await service.build(
        ORG,
        'u1',
        allQuery({ memberIds: ['m3', 'm120'], teamIds: ['t3'] }),
      );

      for (const members of askedFor(query)) {
        expect(members).toEqual(['m120']);
      }
    });

    it('loads nothing when the filters leave nobody', async () => {
      const { service, query } = setup();

      await expect(
        service.build(ORG, 'u1', allQuery({ memberIds: ['someone-else'] })),
      ).resolves.toEqual([]);
      expect(query).not.toHaveBeenCalled();
    });

    it("keeps a manager to the members they're shown", async () => {
      const { service, listActiveForOrganisation } = setup({
        role: MembershipRole.MANAGER,
        managesTeams: ['t1'],
      });

      await service.build(ORG, 'u1', allQuery());

      // The listing is what limits a manager to their teams.
      expect(listActiveForOrganisation).toHaveBeenCalledWith(ORG, 'u1');
    });

    it('keeps a member who manages nobody to their own activity on "all"', async () => {
      const { service, query, listActiveForOrganisation } = setup({
        role: MembershipRole.MEMBER,
      });

      await service.build(ORG, 'u1', allQuery());

      expect(listActiveForOrganisation).not.toHaveBeenCalled();
      for (const members of askedFor(query)) {
        expect(members).toEqual(['m1']);
      }
    });

    it('shows nothing to someone not allowed to view their own activity', async () => {
      const { service, query } = setup(
        { role: MembershipRole.MEMBER },
        { mayViewOwnActivity: false },
      );

      await expect(
        service.build(ORG, 'u1', allQuery({ scope: 'me' })),
      ).resolves.toEqual([]);
      expect(query).not.toHaveBeenCalled();
    });
  });

  describe('the items', () => {
    it('turns samples and milliseconds into seconds, named per member', async () => {
      const { service } = setup(undefined, {
        appRows: [
          {
            dateKey: '2026-12-01',
            membershipId: 'm2',
            projectId: 'p1',
            appName: 'Code',
            samples: '720',
          },
        ],
        siteRows: [
          {
            dateKey: '2026-12-01',
            membershipId: 'm1',
            projectId: null,
            host: 'github.com',
            browser: 'firefox',
            urlUnknown: false,
            activeMs: '90000',
          },
        ],
      });

      await expect(service.build(ORG, 'u1', allQuery())).resolves.toEqual([
        {
          dateKey: '2026-12-01',
          membershipId: 'm2',
          memberName: 'Member 2',
          projectId: 'p1',
          kind: 'app',
          label: 'Code',
          seconds: 3600,
        },
        {
          dateKey: '2026-12-01',
          membershipId: 'm1',
          // No name: their email.
          memberName: 'member1@example.com',
          projectId: null,
          kind: 'site',
          label: 'github.com',
          seconds: 90,
        },
      ]);
    });

    it('names unknown websites by browser and adds up a site seen in two browsers', async () => {
      const site = {
        dateKey: '2026-12-01',
        membershipId: 'm2',
        projectId: 'p1',
        activeMs: '60000',
      };
      const { service } = setup(undefined, {
        siteRows: [
          { ...site, host: 'github.com', browser: 'chrome', urlUnknown: false },
          {
            ...site,
            host: 'github.com',
            browser: 'firefox',
            urlUnknown: false,
          },
          { ...site, host: '', browser: 'firefox', urlUnknown: true },
        ],
      });

      const items = await service.build(ORG, 'u1', allQuery());

      expect(items.map(({ label, seconds }) => ({ label, seconds }))).toEqual([
        { label: 'github.com', seconds: 120 },
        { label: 'Unknown website (Firefox)', seconds: 60 },
      ]);
    });
  });
});
