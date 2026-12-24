import { ForbiddenException } from '@nestjs/common';
import { Repository } from 'typeorm';
import { ActivitySample } from '../../../database/entities/activity-sample.entity';
import { Membership } from '../../../database/entities/membership.entity';
import { OrganisationsService } from '../../../organisations/services/organisations.service';
import { ActivitySamplesService } from '../activity-samples.service';

describe('ActivitySamplesService', () => {
  function makeActivitySamplesRepo(
    alreadyStored: { periodStart: Date }[] = [],
  ) {
    const save = jest.fn().mockResolvedValue(undefined);
    const repo = {
      create: jest.fn((data: unknown) => data),
      save,
      find: jest.fn().mockResolvedValue(alreadyStored),
    } as unknown as Repository<ActivitySample>;
    return { repo, save };
  }

  it('skips periods this device already sent, so a resent batch is not counted twice', async () => {
    const { repo, save } = makeActivitySamplesRepo([
      { periodStart: new Date('2026-09-08T09:00:00.000Z') },
    ]);
    const service = new ActivitySamplesService(
      repo,
      makeMembershipsRepo({ id: 'membership-1' }),
      makeOrganisationsService(),
    );

    await service.recordBatch('org-1', 'user-1', 'device-1', [
      {
        activePercentage: 75,
        periodStart: '2026-09-08T09:00:00.000Z',
        periodEnd: '2026-09-08T09:10:00.000Z',
      },
      {
        activePercentage: 40,
        periodStart: '2026-09-08T09:10:00.000Z',
        periodEnd: '2026-09-08T09:20:00.000Z',
      },
    ]);

    expect(save).toHaveBeenCalledWith([
      expect.objectContaining({
        activePercentage: 40,
        periodStart: new Date('2026-09-08T09:10:00.000Z'),
      }),
    ]);
  });

  function makeMembershipsRepo(membership: unknown) {
    return {
      findOne: jest.fn().mockResolvedValue(membership),
    } as unknown as Repository<Membership>;
  }

  function makeOrganisationsService(activityTrackingEnabled = true) {
    return {
      getCaptureSettings: jest
        .fn()
        .mockResolvedValue({ activityTrackingEnabled }),
    } as unknown as OrganisationsService;
  }

  const SAMPLE = {
    activePercentage: 75,
    periodStart: '2026-09-08T09:00:00.000Z',
    periodEnd: '2026-09-08T09:10:00.000Z',
  };

  it('stores a batch against the signed-in membership and the sending device', async () => {
    const { repo, save } = makeActivitySamplesRepo();
    const service = new ActivitySamplesService(
      repo,
      makeMembershipsRepo({ id: 'membership-1' }),
      makeOrganisationsService(),
    );

    await service.recordBatch('org-1', 'user-1', 'device-1', [SAMPLE]);

    expect(save).toHaveBeenCalledWith([
      {
        organisationId: 'org-1',
        membershipId: 'membership-1',
        deviceId: 'device-1',
        activePercentage: 75,
        periodStart: new Date(SAMPLE.periodStart),
        periodEnd: new Date(SAMPLE.periodEnd),
        keystrokes: null,
        mouseClicks: null,
        mouseMovement: null,
      },
    ]);
  });

  it('stores the keystroke, click and movement counts beside the activity %', async () => {
    const { repo, save } = makeActivitySamplesRepo();
    const service = new ActivitySamplesService(
      repo,
      makeMembershipsRepo({ id: 'membership-1' }),
      makeOrganisationsService(),
    );

    await service.recordBatch('org-1', 'user-1', 'device-1', [
      { ...SAMPLE, keystrokes: 412, mouseClicks: 37, mouseMovement: 18400 },
    ]);

    expect(save).toHaveBeenCalledWith([
      expect.objectContaining({
        activePercentage: 75,
        keystrokes: 412,
        mouseClicks: 37,
        mouseMovement: 18400,
      }),
    ]);
  });

  it('keeps counts the agent could not collect as not available, never 0', async () => {
    const { repo, save } = makeActivitySamplesRepo();
    const service = new ActivitySamplesService(
      repo,
      makeMembershipsRepo({ id: 'membership-1' }),
      makeOrganisationsService(),
    );

    await service.recordBatch('org-1', 'user-1', 'device-1', [
      { ...SAMPLE, keystrokes: null, mouseClicks: null, mouseMovement: null },
      // A partial set is treated as not counted, so no count reads as 0.
      { ...SAMPLE, keystrokes: 5, mouseClicks: null, mouseMovement: 10 },
    ]);

    const [[saved]] = save.mock.calls as [ActivitySample[]][];
    for (const sample of saved) {
      expect(sample).toEqual(
        expect.objectContaining({
          keystrokes: null,
          mouseClicks: null,
          mouseMovement: null,
        }),
      );
    }
  });

  it('drops counts with the rest of the sample while Record activity is off', async () => {
    const { repo, save } = makeActivitySamplesRepo();
    const service = new ActivitySamplesService(
      repo,
      makeMembershipsRepo({ id: 'membership-1' }),
      makeOrganisationsService(false),
    );

    await service.recordBatch('org-1', 'user-1', 'device-1', [
      { ...SAMPLE, keystrokes: 412, mouseClicks: 37, mouseMovement: 18400 },
    ]);

    expect(save).not.toHaveBeenCalled();
  });

  // A shared machine's Device row reflects whoever signed in last, so the
  // membership has to be resolved from the request, never from the Device.
  it('rejects a device whose signed-in user has no active membership', async () => {
    const { repo, save } = makeActivitySamplesRepo();
    const service = new ActivitySamplesService(
      repo,
      makeMembershipsRepo(null),
      makeOrganisationsService(),
    );

    await expect(
      service.recordBatch('org-1', 'user-1', 'device-1', [SAMPLE]),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(save).not.toHaveBeenCalled();
  });

  it('saves every sample in one write rather than one at a time', async () => {
    const { repo, save } = makeActivitySamplesRepo();
    const service = new ActivitySamplesService(
      repo,
      makeMembershipsRepo({ id: 'membership-1' }),
      makeOrganisationsService(),
    );

    await service.recordBatch('org-1', 'user-1', 'device-1', [SAMPLE, SAMPLE]);

    expect(save).toHaveBeenCalledTimes(1);
    expect((save.mock.calls[0] as unknown[][])[0]).toHaveLength(2);
  });

  // The agent stops sampling when Record activity goes off, but an offline
  // queue can still arrive with samples taken before it did.
  it('drops the batch when Record activity is off for the member', async () => {
    const { repo, save } = makeActivitySamplesRepo();
    const service = new ActivitySamplesService(
      repo,
      makeMembershipsRepo({ id: 'membership-1' }),
      makeOrganisationsService(false),
    );

    await service.recordBatch('org-1', 'user-1', 'device-1', [SAMPLE]);

    expect(save).not.toHaveBeenCalled();
  });

  // The agent sends the part-period it was measuring at the switch, and an
  // offline queue arrives whenever it can: measured while recording was on,
  // so it counts. Only what began after the switch — which a stale agent
  // that never heard about it could still send — is dropped.
  it('keeps what was measured before Record activity went off, and drops what began after', async () => {
    const { repo, save } = makeActivitySamplesRepo();
    const service = new ActivitySamplesService(
      repo,
      makeMembershipsRepo({
        id: 'membership-1',
        activityTrackingOffSince: new Date('2026-09-08T09:05:00.000Z'),
      }),
      makeOrganisationsService(false),
    );
    const after = {
      activePercentage: 40,
      periodStart: '2026-09-08T09:10:00.000Z',
      periodEnd: '2026-09-08T09:20:00.000Z',
    };

    await service.recordBatch('org-1', 'user-1', 'device-1', [SAMPLE, after]);

    expect(save).toHaveBeenCalledWith([
      expect.objectContaining({
        periodStart: new Date(SAMPLE.periodStart),
        activePercentage: 75,
      }),
    ]);
  });

  it('saves nothing when every sample began after the switch-off', async () => {
    const { repo, save } = makeActivitySamplesRepo();
    const service = new ActivitySamplesService(
      repo,
      makeMembershipsRepo({
        id: 'membership-1',
        activityTrackingOffSince: new Date('2026-09-08T08:00:00.000Z'),
      }),
      makeOrganisationsService(false),
    );

    await service.recordBatch('org-1', 'user-1', 'device-1', [SAMPLE]);

    expect(save).not.toHaveBeenCalled();
  });
});
