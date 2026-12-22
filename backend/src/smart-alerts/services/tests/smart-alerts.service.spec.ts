import { BadRequestException } from '@nestjs/common';
import type { Repository } from 'typeorm';
import type { Membership } from '../../../database/entities/membership.entity';
import type { Organisation } from '../../../database/entities/organisation.entity';
import type { SmartAlertSettingsVersion } from '../../../database/entities/smart-alert-settings.entity';
import type { Team } from '../../../database/entities/team.entity';
import type { UpdateSmartAlertsDto } from '../../dto/update-smart-alerts.dto';
import { DEFAULT_SMART_ALERT_SETTINGS } from '../../smart-alerts.util';
import { SmartAlertsService } from '../smart-alerts.service';

function makeService({
  latest = null,
  orgSettings = {},
  teamCount = 0,
  membershipCount = 0,
}: {
  latest?: Partial<SmartAlertSettingsVersion> | null;
  orgSettings?: Record<string, unknown>;
  teamCount?: number;
  membershipCount?: number;
} = {}) {
  const versions = {
    findOne: jest
      .fn<Promise<Partial<SmartAlertSettingsVersion> | null>, [unknown]>()
      .mockResolvedValue(latest),
    insert: jest.fn().mockResolvedValue(undefined),
  };
  const teams = {
    count: jest.fn<Promise<number>, [unknown]>().mockResolvedValue(teamCount),
  };
  const memberships = {
    count: jest
      .fn<Promise<number>, [unknown]>()
      .mockResolvedValue(membershipCount),
  };
  const service = new SmartAlertsService(
    versions as unknown as Repository<SmartAlertSettingsVersion>,
    {
      findOneOrFail: jest.fn().mockResolvedValue({ settings: orgSettings }),
    } as unknown as Repository<Organisation>,
    teams as unknown as Repository<Team>,
    memberships as unknown as Repository<Membership>,
  );
  return { service, versions, teams, memberships };
}

const withTeam = {
  ...DEFAULT_SMART_ALERT_SETTINGS,
  underHours: {
    ...DEFAULT_SMART_ALERT_SETTINGS.underHours,
    enabled: true,
    teamIds: ['team-a'],
  },
  excludedMembershipIds: ['member-1'],
} as UpdateSmartAlertsDto;

describe('SmartAlertsService', () => {
  describe('getView', () => {
    it('shows every alert off before anything is saved', async () => {
      const { service } = makeService();
      await expect(service.getView('org-1')).resolves.toEqual({
        settings: DEFAULT_SMART_ALERT_SETTINGS,
        hasExpectedWeeklyHours: false,
      });
    });

    it('says when the organisation has a weekly target', async () => {
      const { service } = makeService({
        orgSettings: { expectedWeeklyHours: 40 },
      });
      await expect(service.getView('org-1')).resolves.toMatchObject({
        hasExpectedWeeklyHours: true,
      });
    });
  });

  describe('save', () => {
    it('adds a new dated copy rather than changing the old one', async () => {
      const { service, versions, teams, memberships } = makeService({
        teamCount: 1,
        membershipCount: 1,
      });

      await service.save('org-1', 'user-1', withTeam);

      // Both lookups stay inside this organisation.
      expect(teams.count.mock.calls[0][0]).toMatchObject({
        where: { organisationId: 'org-1' },
      });
      expect(memberships.count.mock.calls[0][0]).toMatchObject({
        where: { organisationId: 'org-1' },
      });
      expect(versions.insert).toHaveBeenCalledWith({
        organisationId: 'org-1',
        settings: withTeam,
        createdByUserId: 'user-1',
      });
    });

    it('refuses a team from another organisation', async () => {
      const { service, versions } = makeService({
        teamCount: 0,
        membershipCount: 1,
      });
      await expect(
        service.save('org-1', 'user-1', withTeam),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(versions.insert).not.toHaveBeenCalled();
    });

    it('refuses a person from another organisation', async () => {
      const { service, versions } = makeService({
        teamCount: 1,
        membershipCount: 0,
      });
      await expect(
        service.save('org-1', 'user-1', withTeam),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(versions.insert).not.toHaveBeenCalled();
    });
  });

  it('checks a period with the copy saved before it began, and the newest people left out', async () => {
    const { service, versions } = makeService();
    const tuesday = new Date('2026-12-22T00:00:00.000Z');

    await service.settingsFor('org-1', tuesday);

    const [inEffect, newest] = versions.findOne.mock.calls.map(
      ([options]) => options,
    );
    expect(inEffect).toMatchObject({
      where: { organisationId: 'org-1' },
      order: { createdAt: 'DESC' },
    });
    expect(inEffect).toHaveProperty('where.createdAt');
    expect(newest).toEqual({
      where: { organisationId: 'org-1' },
      order: { createdAt: 'DESC' },
    });
  });
});
