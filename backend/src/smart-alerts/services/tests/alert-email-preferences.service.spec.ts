import { BadRequestException, ForbiddenException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { DataSource, Repository } from 'typeorm';
import { MembershipRole } from '../../../database/entities/membership-role.enum';
import type { Membership } from '../../../database/entities/membership.entity';
import { createAlertEmailUnsubscribeToken } from '../../alert-email-unsubscribe-token.util';
import { AlertEmailPreferencesService } from '../alert-email-preferences.service';

const SECRET = 'secret';
const MEMBERSHIP_ID = '11111111-2222-3333-4444-555555555555';

function makeService(membership: Partial<Membership> | null) {
  const update = jest
    .fn<Promise<void>, [unknown, unknown, Record<string, unknown>]>()
    .mockResolvedValue(undefined);
  const record = jest
    .fn<Promise<void>, [unknown, { action: string }]>()
    .mockResolvedValue(undefined);
  const row = membership
    ? ({
        id: MEMBERSHIP_ID,
        userId: 'user-1',
        organisationId: 'org-1',
        role: MembershipRole.ADMIN,
        smartAlertEmailsOff: false,
        summaryEmailOptOuts: [],
        teamMemberships: [],
        organisation: { name: 'Acme' },
        ...membership,
      } as unknown as Membership)
    : null;
  const service = new AlertEmailPreferencesService(
    {
      findOne: jest.fn().mockResolvedValue(row),
    } as unknown as Repository<Membership>,
    {
      transaction: (run: (manager: unknown) => Promise<void>) =>
        run({ update }),
    } as unknown as DataSource,
    { record },
    { getOrThrow: () => SECRET } as unknown as ConfigService,
  );
  return { service, update, record, row };
}

describe('AlertEmailPreferencesService', () => {
  it('is on by default for an admin', async () => {
    const { service } = makeService({});
    expect(await service.getOwn('org-1', 'user-1')).toEqual({
      available: true,
      enabled: true,
    });
  });

  it('is not available to a plain member', async () => {
    const { service } = makeService({ role: MembershipRole.MEMBER });
    expect(await service.getOwn('org-1', 'user-1')).toEqual({
      available: false,
      enabled: false,
    });
    await expect(service.setOwn('org-1', 'user-1', false)).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('turns it off without touching summary emails', async () => {
    const { service, update, record } = makeService({});

    expect(await service.setOwn('org-1', 'user-1', false)).toEqual({
      available: true,
      enabled: false,
    });
    expect(update.mock.calls[0][2]).toEqual({ smartAlertEmailsOff: true });
    expect(record.mock.calls[0][1]).toMatchObject({
      action: 'smart_alert_email.turned_off',
    });
  });

  it('turns it off from the email link, without signing in', async () => {
    const { service, update } = makeService({});
    const token = createAlertEmailUnsubscribeToken(MEMBERSHIP_ID, SECRET);

    expect(await service.unsubscribe(token)).toEqual({
      organisationName: 'Acme',
    });
    expect(update.mock.calls[0][2]).toEqual({ smartAlertEmailsOff: true });
  });

  it('refuses a link it did not sign', async () => {
    const { service } = makeService({});
    await expect(service.unsubscribe('bad.token')).rejects.toThrow(
      BadRequestException,
    );
  });
});
