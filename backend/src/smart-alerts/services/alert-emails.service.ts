import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Repository } from 'typeorm';
import { isValidTimezone } from '../../common/timezone.util';
import { MembershipRole } from '../../database/entities/membership-role.enum';
import { MembershipStatus } from '../../database/entities/membership-status.enum';
import { Membership } from '../../database/entities/membership.entity';
import { Organisation } from '../../database/entities/organisation.entity';
import { SmartAlertEmailFlag } from '../../database/entities/smart-alert-email-flag.entity';
import { SmartAlertEmail } from '../../database/entities/smart-alert-email.entity';
import { SmartAlertFlag } from '../../database/entities/smart-alert-flag.entity';
import { EmailService } from '../../email/services/email.service';
import { MembershipsService } from '../../members/services/memberships.service';
import {
  dueSummaryPeriods,
  type DayRange,
} from '../../summary-emails/summary-period.util';
import {
  buildAlertEmail,
  type AlertEmailLine,
} from '../alert-email-content.util';
import { createAlertEmailUnsubscribeToken } from '../alert-email-unsubscribe-token.util';
import { flagActivityPath } from '../flag-activity-path.util';
import { receivesAlertEmails } from './alert-email-preferences.service';
import { HoursCheckService } from './hours-check.service';
import { NonWorkCheckService } from './non-work-check.service';
import { SmartAlertNotificationsService } from './smart-alert-notifications.service';

const DEFAULT_TIMEZONE = 'UTC';
/** Keeps a big morning under the mail provider's rate limit, as summary
 * emails do. */
const SEND_INTERVAL_MS = 500;

export type AlertEmailOutcome = 'sent' | 'failed' | 'skipped';

interface OrganisationSettings {
  timezone?: string;
  weekStartsOn?: 'sunday' | 'monday';
}

/**
 * The morning alert email: one per admin or manager, at the summary
 * emails' hour, listing everyone flagged yesterday — and last week, the
 * morning after a week ends — whom they can see. Nobody flagged, no email.
 */
@Injectable()
export class AlertEmailsService {
  private readonly logger = new Logger(AlertEmailsService.name);
  private readonly frontendUrl: string;
  private readonly secret: string;
  private running = false;
  private lastDeliveryAt = 0;

  constructor(
    @InjectRepository(Organisation)
    private readonly organisations: Repository<Organisation>,
    @InjectRepository(Membership)
    private readonly memberships: Repository<Membership>,
    @InjectRepository(SmartAlertFlag)
    private readonly flags: Repository<SmartAlertFlag>,
    @InjectRepository(SmartAlertEmail)
    private readonly emails: Repository<SmartAlertEmail>,
    @InjectRepository(SmartAlertEmailFlag)
    private readonly emailFlags: Repository<SmartAlertEmailFlag>,
    private readonly hoursCheckService: HoursCheckService,
    private readonly nonWorkCheckService: NonWorkCheckService,
    private readonly membershipsService: MembershipsService,
    private readonly emailService: EmailService,
    private readonly notificationsService: SmartAlertNotificationsService,
    configService: ConfigService,
  ) {
    this.frontendUrl = configService.getOrThrow<string>('FRONTEND_URL');
    this.secret = configService.getOrThrow<string>('JWT_SECRET');
  }

  // waitForCompletion: never overlaps its last run, and lets a shutdown wait
  // for it (see CronShutdownService).
  @Cron(CronExpression.EVERY_10_MINUTES, {
    name: 'smart-alert-emails',
    waitForCompletion: true,
  })
  async sendDueEmails(now: Date = new Date()): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const organisations = await this.organisations.find({
        where: { suspendedAt: IsNull() },
      });
      for (const organisation of organisations) {
        try {
          await this.runOrganisation(organisation, now);
        } catch (error) {
          // One broken Organisation must not stop the rest.
          this.logger.error(
            `Alert emails for organisation ${organisation.id} crashed: ${(error as Error).message}`,
          );
        }
      }
    } finally {
      this.running = false;
    }
  }

  async runOrganisation(
    organisation: Organisation,
    now: Date,
  ): Promise<AlertEmailOutcome[]> {
    if (organisation.suspendedAt) return [];
    const settings = (organisation.settings ?? {}) as OrganisationSettings;
    const zone =
      settings.timezone && isValidTimezone(settings.timezone)
        ? settings.timezone
        : DEFAULT_TIMEZONE;
    // The summary emails' hour, in the Organisation's zone.
    const due = dueSummaryPeriods(
      now,
      zone,
      settings.weekStartsOn === 'sunday' ? 'sunday' : 'monday',
    );
    const day = due.find((period) => period.period === 'daily')?.range;
    if (!day) return [];
    const week =
      due.find((period) => period.period === 'weekly')?.range ?? null;

    // Everyone who oversees somebody gets the bell notification; the email
    // only those who haven't stopped it.
    const recipients = (
      await this.memberships.find({
        where: {
          organisationId: organisation.id,
          status: MembershipStatus.ACTIVE,
        },
        relations: { user: true, teamMemberships: true },
      })
    ).filter(receivesAlertEmails);
    if (recipients.length === 0) return [];

    // Most ticks after the first find everyone already done.
    const emailed = new Set(
      (
        await this.emails.find({
          where: {
            organisationId: organisation.id,
            dayKey: day.fromKey,
          },
          select: { membershipId: true },
        })
      ).map((email) => email.membershipId),
    );
    const notified = await this.notificationsService.notifiedFor(
      organisation.id,
      day.fromKey,
    );
    const wantsEmail = (recipient: Membership) =>
      !recipient.smartAlertEmailsOff && !emailed.has(recipient.id);
    const waiting = recipients.filter(
      (recipient) => wantsEmail(recipient) || !notified.has(recipient.id),
    );
    if (waiting.length === 0) return [];

    // Normally done an hour ago; makes sure, so a late check can't leave
    // flags out of the email. Both skip what they've already checked.
    await this.hoursCheckService.runOrganisation(organisation, now);
    await this.nonWorkCheckService.runOrganisation(organisation, now);

    const flags = await this.flagsFor(organisation.id, day, week);
    if (flags.length === 0) return [];
    const lines = await this.linesFor(organisation, flags);

    const outcomes: AlertEmailOutcome[] = [];
    for (const recipient of waiting) {
      // Admins hear about everyone; managers about the people they can see
      // elsewhere in hiday, scoped exactly as the member list is.
      const visible = await this.visibleTo(organisation.id, recipient);
      const theirs = flags.filter(
        (flag) => visible === 'everyone' || visible.has(flag.membershipId),
      );
      // Nobody they can see was flagged: no email, no notification, and no
      // row, so nothing stands in the way if they gain a team later the
      // same morning.
      if (theirs.length === 0) {
        if (wantsEmail(recipient)) outcomes.push('skipped');
        continue;
      }
      const notificationId =
        notified.get(recipient.id) ??
        (await this.notificationsService.create(
          organisation.id,
          recipient.id,
          day.fromKey,
          theirs.map((flag) => flag.id),
        ));
      if (wantsEmail(recipient)) {
        outcomes.push(
          await this.sendOne(
            organisation,
            recipient,
            day,
            week,
            theirs,
            lines,
            visible === 'everyone' ? 'admin' : 'manager',
            `${this.frontendUrl}/organisations/${organisation.publicId}/notifications/${notificationId}`,
          ),
        );
      }
    }
    return outcomes;
  }

  private async sendOne(
    organisation: Organisation,
    recipient: Membership,
    day: DayRange,
    week: DayRange | null,
    theirs: SmartAlertFlag[],
    lines: Map<string, AlertEmailLine>,
    readerRole: 'admin' | 'manager',
    viewUrl: string,
  ): Promise<AlertEmailOutcome> {
    // Claim first: only the run whose insert lands sends it.
    const claim = await this.emails
      .createQueryBuilder()
      .insert()
      .into(SmartAlertEmail)
      .values({
        organisationId: organisation.id,
        membershipId: recipient.id,
        dayKey: day.fromKey,
      })
      .orIgnore()
      .returning(['id'])
      .execute();
    const emailId = (claim.raw as { id: string }[])[0]?.id;
    if (!emailId) return 'skipped';

    try {
      // What this email carries, recorded before it goes: an email can't
      // go out without a record of who was told about what. Those whose
      // email has a `sentAt` were told.
      await this.emailFlags.insert(
        theirs.map((flag) => ({ emailId, flagId: flag.id })),
      );
      const token = createAlertEmailUnsubscribeToken(recipient.id, this.secret);
      const content = buildAlertEmail({
        organisationName: organisation.name,
        day,
        week,
        lines: theirs.map((flag) => lines.get(flag.id)!),
        readerRole,
        viewUrl,
        unsubscribeUrl: `${this.frontendUrl}/unsubscribe/alerts?token=${encodeURIComponent(token)}`,
        settingsUrl: `${this.frontendUrl}/account/edit`,
      });
      await this.paceDelivery();
      const result = await this.emailService.sendSmartAlertEmail({
        to: recipient.user.email,
        subject: content.subject,
        html: content.html,
      });
      if (!result.sent) {
        await this.emails.update(
          { id: emailId },
          { error: (result.error ?? 'Not sent.').slice(0, 500) },
        );
        return 'failed';
      }
      await this.emails.update(
        { id: emailId },
        { sentAt: new Date(), error: null },
      );
      return 'sent';
    } catch (error) {
      const message = (error as Error).message.slice(0, 500);
      this.logger.error(`Alert email for ${recipient.id} failed: ${message}`);
      await this.emails.update({ id: emailId }, { error: message });
      return 'failed';
    }
  }

  private async visibleTo(
    organisationId: string,
    recipient: Membership,
  ): Promise<'everyone' | Set<string>> {
    if (recipient.role === MembershipRole.ADMIN) return 'everyone';
    const listed = await this.membershipsService.listActiveForOrganisation(
      organisationId,
      recipient.userId,
    );
    return new Set(listed.map((member) => member.id));
  }

  /** Yesterday's flags, plus last week's on the morning after a week. */
  private async flagsFor(
    organisationId: string,
    day: DayRange,
    week: DayRange | null,
  ): Promise<SmartAlertFlag[]> {
    return this.flags.find({
      where: [
        { organisationId, period: 'daily', periodStart: day.fromKey },
        ...(week
          ? [
              {
                organisationId,
                period: 'weekly' as const,
                periodStart: week.fromKey,
              },
            ]
          : []),
      ],
    });
  }

  /** Each flag as an email line, keyed by flag id. */
  private async linesFor(
    organisation: Organisation,
    flags: SmartAlertFlag[],
  ): Promise<Map<string, AlertEmailLine>> {
    const people = new Map(
      (
        await this.memberships.find({
          where: {
            organisationId: organisation.id,
            id: In([...new Set(flags.map((flag) => flag.membershipId))]),
          },
          relations: { user: true },
        })
      ).map((membership) => [membership.id, membership]),
    );
    return new Map(
      flags.map((flag) => {
        const user = people.get(flag.membershipId)?.user;
        const path = flagActivityPath(organisation.publicId, flag);
        return [
          flag.id,
          {
            alert: flag.alert,
            period: flag.period,
            membershipId: flag.membershipId,
            name: user?.name ?? user?.email ?? 'Someone',
            expectedSeconds: flag.expectedSeconds,
            workedSeconds: flag.workedSeconds,
            details: flag.details,
            url: `${this.frontendUrl}${path}`,
          },
        ];
      }),
    );
  }

  /** A big morning sent back to back outruns the mail provider's rate
   * limit, and a refused send isn't retried. Only real deliveries wait. */
  private async paceDelivery(): Promise<void> {
    if (!this.emailService.isDelivering) return;
    const wait = this.lastDeliveryAt + SEND_INTERVAL_MS - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    this.lastDeliveryAt = Date.now();
  }
}
