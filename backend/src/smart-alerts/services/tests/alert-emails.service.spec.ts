import type { ConfigService } from '@nestjs/config';
import type { Repository } from 'typeorm';
import { MembershipRole } from '../../../database/entities/membership-role.enum';
import type { Membership } from '../../../database/entities/membership.entity';
import type { Organisation } from '../../../database/entities/organisation.entity';
import type { SmartAlertEmailFlag } from '../../../database/entities/smart-alert-email-flag.entity';
import type { SmartAlertEmail } from '../../../database/entities/smart-alert-email.entity';
import type { SmartAlertFlag } from '../../../database/entities/smart-alert-flag.entity';
import type { EmailService } from '../../../email/services/email.service';
import type { MembershipsService } from '../../../members/services/memberships.service';
import { AlertEmailsService } from '../alert-emails.service';
import type { HoursCheckService } from '../hours-check.service';
import type { NonWorkCheckService } from '../non-work-check.service';
import type { SmartAlertNotificationsService } from '../smart-alert-notifications.service';

const HOUR = 3600;
// Tuesday 2026-12-22, 07:30 UTC: the summary hour has passed.
const NOW = new Date('2026-12-22T07:30:00Z');

function person(id: string, overrides: Partial<Membership> = {}): Membership {
  return {
    id,
    userId: `user-${id}`,
    organisationId: 'org-1',
    role: MembershipRole.MEMBER,
    smartAlertEmailsOff: false,
    teamMemberships: [],
    user: { email: `${id}@example.com`, name: `User ${id}` },
    ...overrides,
  } as unknown as Membership;
}

const admin = person('admin', { role: MembershipRole.ADMIN });
const manager = person('manager', {
  role: MembershipRole.MANAGER,
  teamMemberships: [{ teamId: 't1', isManager: true }],
} as unknown as Partial<Membership>);

function flag(id: string, membershipId: string): SmartAlertFlag {
  return {
    id,
    organisationId: 'org-1',
    membershipId,
    alert: 'under_hours',
    period: 'daily',
    periodStart: '2026-12-21',
    expectedSeconds: 8 * HOUR,
    workedSeconds: 5 * HOUR,
    details: null,
  } as SmartAlertFlag;
}

function makeService({
  recipients = [admin, manager],
  flags = [flag('f1', 'p1'), flag('f2', 'p2')],
  managerSees = ['p1'],
  alreadySent = [] as string[],
  alreadyNotified = [] as string[],
  sendResult = { sent: true, error: null as string | null },
} = {}) {
  const claimed: unknown[] = [];
  let nextId = 0;
  const queryBuilder = {
    insert: () => queryBuilder,
    into: () => queryBuilder,
    values: (values: unknown) => {
      claimed.push(values);
      return queryBuilder;
    },
    orIgnore: () => queryBuilder,
    returning: () => queryBuilder,
    execute: () => Promise.resolve({ raw: [{ id: `email-${++nextId}` }] }),
  };
  const emails = {
    find: jest
      .fn()
      .mockResolvedValue(alreadySent.map((membershipId) => ({ membershipId }))),
    createQueryBuilder: () => queryBuilder,
    update: jest.fn().mockResolvedValue(undefined),
  };
  const emailFlags = { insert: jest.fn().mockResolvedValue(undefined) };
  const memberships = {
    find: jest
      .fn()
      .mockImplementation((options: { where: { id?: unknown } }) =>
        Promise.resolve(
          options.where.id ? ['p1', 'p2'].map((id) => person(id)) : recipients,
        ),
      ),
  };
  const sendSmartAlertEmail = jest
    .fn<
      Promise<{ sent: boolean; error: string | null }>,
      [{ to: string; subject: string; html: string }]
    >()
    .mockResolvedValue(sendResult);
  const hoursRun = jest.fn().mockResolvedValue([]);
  const notify = jest
    .fn<Promise<string>, [string, string, string, string[]]>()
    .mockImplementation((_org, membershipId) =>
      Promise.resolve(`notification-${membershipId}`),
    );
  const nonWorkRun = jest.fn().mockResolvedValue([]);

  const flagsFind = jest
    .fn<Promise<SmartAlertFlag[]>, [unknown]>()
    .mockResolvedValue(flags);
  const service = new AlertEmailsService(
    { find: jest.fn() } as unknown as Repository<Organisation>,
    memberships as unknown as Repository<Membership>,
    { find: flagsFind } as unknown as Repository<SmartAlertFlag>,
    emails as unknown as Repository<SmartAlertEmail>,
    emailFlags as unknown as Repository<SmartAlertEmailFlag>,
    { runOrganisation: hoursRun } as unknown as HoursCheckService,
    { runOrganisation: nonWorkRun } as unknown as NonWorkCheckService,
    {
      listActiveForOrganisation: jest
        .fn()
        .mockResolvedValue(managerSees.map((id) => ({ id }))),
    } as unknown as MembershipsService,
    {
      sendSmartAlertEmail,
      isDelivering: false,
    } as unknown as EmailService,
    {
      notifiedFor: jest
        .fn()
        .mockResolvedValue(
          new Map(alreadyNotified.map((id) => [id, `existing-${id}`])),
        ),
      create: notify,
    } as unknown as SmartAlertNotificationsService,
    {
      getOrThrow: (key: string) =>
        key === 'FRONTEND_URL' ? 'https://app.test' : 'secret',
    } as unknown as ConfigService,
  );
  const organisation = {
    id: 'org-1',
    publicId: 7,
    name: 'Acme',
    suspendedAt: null,
    settings: { timezone: 'UTC' },
  } as unknown as Organisation;
  return {
    service,
    organisation,
    sendSmartAlertEmail,
    emailFlags,
    emails,
    claimed,
    hoursRun,
    nonWorkRun,
    flagsFind,
    notify,
  };
}

describe('AlertEmailsService', () => {
  it('sends admins every flag and managers only the people they can see', async () => {
    const { service, organisation, sendSmartAlertEmail, emailFlags } =
      makeService();

    expect(await service.runOrganisation(organisation, NOW)).toEqual([
      'sent',
      'sent',
    ]);

    const [toAdmin, toManager] = sendSmartAlertEmail.mock.calls.map(
      ([message]) => message,
    );
    expect(toAdmin.to).toBe('admin@example.com');
    expect(toAdmin.html).toContain('User p1');
    expect(toAdmin.html).toContain('User p2');
    expect(toManager.to).toBe('manager@example.com');
    expect(toManager.html).toContain('User p1');
    expect(toManager.html).not.toContain('User p2');
    expect(toAdmin.html).toContain("you're an admin of Acme");
    expect(toManager.html).toContain('You only see people in your teams.');
    // Who was told about what.
    expect(emailFlags.insert.mock.calls).toEqual([
      [
        [
          { emailId: 'email-1', flagId: 'f1' },
          { emailId: 'email-1', flagId: 'f2' },
        ],
      ],
      [[{ emailId: 'email-2', flagId: 'f1' }]],
    ]);
  });

  it('links each person to their Timesheet for that day', async () => {
    const { service, organisation, sendSmartAlertEmail } = makeService({
      recipients: [admin],
      flags: [flag('f1', 'p1')],
    });

    await service.runOrganisation(organisation, NOW);

    expect(sendSmartAlertEmail.mock.calls[0][0].html).toContain(
      'https://app.test/organisations/7/time_entries?member=p1&amp;date=2026-12-21',
    );
  });

  it('runs the checks first, so a late check is not missed', async () => {
    const { service, organisation, hoursRun, nonWorkRun } = makeService();

    await service.runOrganisation(organisation, NOW);

    expect(hoursRun).toHaveBeenCalledWith(organisation, NOW);
    expect(nonWorkRun).toHaveBeenCalledWith(organisation, NOW);
  });

  it('sends nothing when nobody was flagged', async () => {
    const { service, organisation, sendSmartAlertEmail, claimed } = makeService(
      { flags: [] },
    );

    expect(await service.runOrganisation(organisation, NOW)).toEqual([]);
    expect(sendSmartAlertEmail).not.toHaveBeenCalled();
    expect(claimed).toEqual([]);
  });

  it('sends a manager nothing when nobody they can see was flagged', async () => {
    const { service, organisation, sendSmartAlertEmail } = makeService({
      recipients: [manager],
      managerSees: ['someone-else'],
    });

    expect(await service.runOrganisation(organisation, NOW)).toEqual([
      'skipped',
    ]);
    expect(sendSmartAlertEmail).not.toHaveBeenCalled();
  });

  it('never sends twice: skips anyone already sent this morning', async () => {
    const { service, organisation, sendSmartAlertEmail } = makeService({
      alreadySent: ['admin', 'manager'],
      alreadyNotified: ['admin', 'manager'],
    });

    expect(await service.runOrganisation(organisation, NOW)).toEqual([]);
    expect(sendSmartAlertEmail).not.toHaveBeenCalled();
  });

  it('does nothing before the summary hour', async () => {
    const { service, organisation, sendSmartAlertEmail, hoursRun } =
      makeService();

    expect(
      await service.runOrganisation(
        organisation,
        new Date('2026-12-22T06:59:00Z'),
      ),
    ).toEqual([]);
    expect(hoursRun).not.toHaveBeenCalled();
    expect(sendSmartAlertEmail).not.toHaveBeenCalled();
  });

  it('keeps a failed send recorded, never marked sent', async () => {
    const { service, organisation, emails } = makeService({
      recipients: [admin],
      sendResult: { sent: false, error: 'Rate limited' },
    });

    expect(await service.runOrganisation(organisation, NOW)).toEqual([
      'failed',
    ]);
    expect(emails.update).toHaveBeenCalledWith(
      { id: 'email-1' },
      { error: 'Rate limited' },
    );
    expect(emails.update).not.toHaveBeenCalledWith(
      { id: 'email-1' },
      expect.objectContaining({ sentAt: expect.any(Date) as unknown }),
    );
  });

  it('sends nothing if who was told cannot be recorded', async () => {
    const { service, organisation, emails, emailFlags, sendSmartAlertEmail } =
      makeService({ recipients: [admin] });
    emailFlags.insert.mockRejectedValue(new Error('db down'));

    expect(await service.runOrganisation(organisation, NOW)).toEqual([
      'failed',
    ]);
    expect(sendSmartAlertEmail).not.toHaveBeenCalled();
    expect(emails.update).toHaveBeenCalledWith(
      { id: 'email-1' },
      { error: 'db down' },
    );
  });

  it("adds last week's flags on the first morning of a week", async () => {
    const weekly = {
      ...flag('fw', 'p2'),
      period: 'weekly',
      periodStart: '2026-12-14',
      expectedSeconds: 40 * HOUR,
      workedSeconds: 30 * HOUR,
    } as SmartAlertFlag;
    const { service, organisation, sendSmartAlertEmail, flagsFind } =
      makeService({ recipients: [admin], flags: [flag('f1', 'p1'), weekly] });
    // Monday 2026-12-21, 07:30 UTC: Sunday is yesterday, and last week
    // (14–20 Dec) has just ended.
    const monday = new Date('2026-12-21T07:30:00Z');

    await service.runOrganisation(organisation, monday);

    expect(flagsFind.mock.calls[0][0]).toEqual({
      where: [
        { organisationId: 'org-1', period: 'daily', periodStart: '2026-12-20' },
        {
          organisationId: 'org-1',
          period: 'weekly',
          periodStart: '2026-12-14',
        },
      ],
    });
    const { html } = sendSmartAlertEmail.mock.calls[0][0];
    expect(html).toContain('Worked less than expected · yesterday');
    expect(html).toContain('Worked less than expected · last week (Dec 14–20)');
    expect(html).toContain('30h 00m of 40h 00m');
    expect(html).toContain('−10h 00m');
  });

  it('leaves last week out on other mornings', async () => {
    const { service, organisation, flagsFind } = makeService({
      recipients: [admin],
    });

    await service.runOrganisation(organisation, NOW);

    expect(flagsFind.mock.calls[0][0]).toEqual({
      where: [
        { organisationId: 'org-1', period: 'daily', periodStart: '2026-12-21' },
      ],
    });
  });

  it('adds a bell notification for each reader, scoped like the email', async () => {
    const { service, organisation, notify } = makeService();

    await service.runOrganisation(organisation, NOW);

    expect(notify.mock.calls).toEqual([
      ['org-1', 'admin', '2026-12-21', ['f1', 'f2']],
      ['org-1', 'manager', '2026-12-21', ['f1']],
    ]);
  });

  it('still adds the bell notification when the email was stopped', async () => {
    const { service, organisation, notify, sendSmartAlertEmail } = makeService({
      recipients: [
        person('admin', {
          role: MembershipRole.ADMIN,
          smartAlertEmailsOff: true,
        }),
      ],
    });

    expect(await service.runOrganisation(organisation, NOW)).toEqual([]);
    expect(sendSmartAlertEmail).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith('org-1', 'admin', '2026-12-21', [
      'f1',
      'f2',
    ]);
  });

  it('does not add a second notification the same morning', async () => {
    const { service, organisation, notify, sendSmartAlertEmail } = makeService({
      recipients: [admin],
      alreadyNotified: ['admin'],
    });

    await service.runOrganisation(organisation, NOW);

    expect(notify).not.toHaveBeenCalled();
    expect(sendSmartAlertEmail).toHaveBeenCalledTimes(1);
  });

  it("links the email to the reader's notification in Hi Day", async () => {
    const { service, organisation, sendSmartAlertEmail } = makeService({
      recipients: [admin],
    });

    await service.runOrganisation(organisation, NOW);

    expect(sendSmartAlertEmail.mock.calls[0][0].html).toContain(
      'href="https://app.test/organisations/7/notifications/notification-admin"',
    );
  });

  it('reuses the notification already made this morning for the link', async () => {
    const { service, organisation, sendSmartAlertEmail } = makeService({
      recipients: [admin],
      alreadyNotified: ['admin'],
    });

    await service.runOrganisation(organisation, NOW);

    expect(sendSmartAlertEmail.mock.calls[0][0].html).toContain(
      '/notifications/existing-admin"',
    );
  });
});
