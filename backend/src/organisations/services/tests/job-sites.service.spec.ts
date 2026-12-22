import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { DataSource, Repository } from 'typeorm';
import type { JobSite } from '../../../database/entities/job-site.entity';
import type { Organisation } from '../../../database/entities/organisation.entity';
import { JobSitesService } from '../job-sites.service';

const office = {
  id: 'site-1',
  organisationId: 'org-1',
  name: 'Office',
  latitude: -18.9,
  longitude: 47.5,
  radiusMeters: 150,
} as JobSite;

function setup(options: { tracking?: boolean; sites?: JobSite[] } = {}) {
  const sites = options.sites ?? [office];
  const countQuery = { getCount: jest.fn().mockResolvedValue(0) };
  const siteRepo = {
    find: jest.fn().mockResolvedValue(sites),
    countBy: jest.fn().mockResolvedValue(sites.length),
    findOneBy: jest.fn(({ id }: { id: string }) =>
      Promise.resolve(sites.find((site) => site.id === id) ?? null),
    ),
    create: jest.fn((fields: Partial<JobSite>) => ({ ...fields })),
    save: jest.fn((site: Partial<JobSite>) =>
      Promise.resolve({ id: 'site-new', ...site }),
    ),
    remove: jest.fn().mockResolvedValue(undefined),
    createQueryBuilder: jest.fn(() => ({
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getCount: countQuery.getCount,
    })),
  };
  const organisations = {
    findOneBy: jest.fn().mockResolvedValue({
      id: 'org-1',
      settings:
        options.tracking === undefined
          ? {}
          : { locationTracking: options.tracking },
    }),
  };
  const record = jest.fn().mockResolvedValue(undefined);
  const dataSource = {
    transaction: jest.fn((run: (manager: unknown) => unknown) => run({})),
  };
  const service = new JobSitesService(
    siteRepo as unknown as Repository<JobSite>,
    organisations as unknown as Repository<Organisation>,
    dataSource as unknown as DataSource,
    { record },
  );
  return { service, siteRepo, record, countQuery };
}

describe('JobSitesService.stampFor', () => {
  const insideOffice = {
    latitude: -18.9005,
    longitude: 47.5,
    accuracyMeters: 12,
  };

  it('keeps nothing while the organisation has location tracking off', async () => {
    const { service } = setup();
    expect(await service.stampFor('org-1', insideOffice)).toBeNull();
  });

  it('stamps the fix with the job site it fell in', async () => {
    const { service } = setup({ tracking: true });
    expect(await service.stampFor('org-1', insideOffice)).toEqual({
      ...insideOffice,
      jobSiteName: 'Office',
    });
  });

  it('stamps a fix outside every site with no site name', async () => {
    const { service } = setup({ tracking: true });
    const stamp = await service.stampFor('org-1', {
      latitude: -19.5,
      longitude: 47.5,
      accuracyMeters: 12,
    });
    expect(stamp?.jobSiteName).toBeNull();
  });

  it('drops an unusable fix rather than throwing', async () => {
    const { service } = setup({ tracking: true });
    await expect(
      service.stampFor('org-1', {
        latitude: 1,
        longitude: 2,
        accuracyMeters: -1,
      }),
    ).resolves.toBeNull();
  });
});

describe('JobSitesService — managing the list', () => {
  const dto = {
    name: 'Yard',
    latitude: -18.95,
    longitude: 47.52,
    radiusMeters: 200,
  };

  it('adds a site and records who added it', async () => {
    const { service, record } = setup();
    const site = await service.create('org-1', 'user-1', dto);

    expect(site).toEqual({ id: 'site-new', ...dto });
    expect(record).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        action: 'job_site.created',
        actorUserId: 'user-1',
      }),
    );
  });

  it('refuses a second site with the same name in any case', async () => {
    const { service, countQuery } = setup();
    countQuery.getCount.mockResolvedValue(1);
    await expect(
      service.create('org-1', 'user-1', { ...dto, name: 'office' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('records what a change was, before and after', async () => {
    const { service, record } = setup({ sites: [{ ...office }] });
    await service.update('org-1', 'user-1', 'site-1', {
      ...dto,
      name: 'Office',
    });
    const [, input] = record.mock.calls[0] as [
      unknown,
      { metadata: { from: unknown; to: unknown } },
    ];
    const { metadata } = input;
    expect(metadata.from).toMatchObject({ latitude: -18.9, radiusMeters: 150 });
    expect(metadata.to).toMatchObject({ latitude: -18.95, radiusMeters: 200 });
  });

  it("won't touch another organisation's site", async () => {
    const { service } = setup();
    await expect(
      service.remove('org-1', 'user-1', 'site-elsewhere'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});
