import {
  BadRequestException,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { AuditLogService } from '../../audit-log/services/audit-log.service';
import { actsAsManager } from '../../common/manager-scope.util';
import { MembershipRole } from '../../database/entities/membership-role.enum';
import { MembershipStatus } from '../../database/entities/membership-status.enum';
import { Membership } from '../../database/entities/membership.entity';
import { verifyAlertEmailUnsubscribeToken } from '../alert-email-unsubscribe-token.util';

export interface AlertEmailPreference {
  /** Only admins and team managers are sent the alert email. */
  available: boolean;
  /** Whether it reaches them: available, and not stopped. */
  enabled: boolean;
}

/** Whether this person is someone the morning alert email goes to. */
export function receivesAlertEmails(membership: Membership): boolean {
  return membership.role === MembershipRole.ADMIN || actsAsManager(membership);
}

/**
 * Each admin's and manager's own say over the morning alert email. Kept
 * apart from their summary emails: stopping one never touches the other.
 */
@Injectable()
export class AlertEmailPreferencesService {
  private readonly secret: string;

  constructor(
    @InjectRepository(Membership)
    private readonly memberships: Repository<Membership>,
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly auditLogService: AuditLogService,
    configService: ConfigService,
  ) {
    this.secret = configService.getOrThrow<string>('JWT_SECRET');
  }

  async getOwn(
    organisationId: string,
    userId: string,
  ): Promise<AlertEmailPreference> {
    return this.preferenceOf(await this.ownMembership(organisationId, userId));
  }

  async setOwn(
    organisationId: string,
    userId: string,
    enabled: boolean,
  ): Promise<AlertEmailPreference> {
    const membership = await this.ownMembership(organisationId, userId);
    if (!receivesAlertEmails(membership)) {
      throw new ForbiddenException('The alert email is not sent to you.');
    }
    await this.save(membership, !enabled, userId);
    return this.preferenceOf(membership);
  }

  /**
   * The "Stop these alerts" link. Works without signing in — the signed
   * token is the proof — and only ever switches the alert email off.
   * Repeating it is harmless.
   */
  async unsubscribe(token: string): Promise<{ organisationName: string }> {
    const membershipId = verifyAlertEmailUnsubscribeToken(token, this.secret);
    if (!membershipId) {
      throw new BadRequestException('This link is not valid.');
    }
    const membership = await this.memberships.findOne({
      where: { id: membershipId },
      relations: { organisation: true },
    });
    if (!membership) {
      throw new BadRequestException('This link no longer works.');
    }
    await this.save(membership, true, membership.userId);
    return { organisationName: membership.organisation.name };
  }

  private async ownMembership(
    organisationId: string,
    userId: string,
  ): Promise<Membership> {
    const membership = await this.memberships.findOne({
      where: { organisationId, userId, status: MembershipStatus.ACTIVE },
      relations: { teamMemberships: true },
    });
    if (!membership) {
      throw new ForbiddenException(
        'You do not have access to this organisation.',
      );
    }
    return membership;
  }

  private preferenceOf(membership: Membership): AlertEmailPreference {
    const available = receivesAlertEmails(membership);
    return { available, enabled: available && !membership.smartAlertEmailsOff };
  }

  private async save(
    membership: Membership,
    off: boolean,
    actorUserId: string,
  ): Promise<void> {
    if (membership.smartAlertEmailsOff === off) return;
    membership.smartAlertEmailsOff = off;
    await this.dataSource.transaction(async (manager) => {
      await manager.update(
        Membership,
        { id: membership.id },
        { smartAlertEmailsOff: off },
      );
      await this.auditLogService.record(manager, {
        action: off
          ? 'smart_alert_email.turned_off'
          : 'smart_alert_email.turned_on',
        organisationId: membership.organisationId,
        actorUserId,
        metadata: { membershipId: membership.id },
      });
    });
  }
}
