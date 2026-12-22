import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { Request } from 'express';
import { IsNull, Repository } from 'typeorm';
import { hashToken } from '../common/hash-token.util';
import { DeviceSession } from '../database/entities/device-session.entity';
import { Membership } from '../database/entities/membership.entity';
import { MembershipStatus } from '../database/entities/membership-status.enum';
import { DevicePlatform } from '../database/entities/device-platform.enum';

export interface DeviceAuthenticatedRequest extends Request {
  deviceId: string;
  deviceSessionId: string;
  /**
   * From `DeviceSession.userId`/`organisationId`, not `Device`'s own
   * columns — a shared machine's `Device` row reflects whoever logged in
   * *last*, while the session tied to this specific bearer token still
   * knows who (and which org) it was actually issued to. See CONTEXT.md's
   * Device entry and `DeviceSession`'s field comments.
   */
  userId: string;
  organisationId: string;
  /** Whether this is the desktop app or a phone — see `timerSourceFor`. */
  devicePlatform: DevicePlatform;
}

const SIGNED_OUT_MESSAGE =
  "You've been signed out — please log in to continue.";

@Injectable()
export class DeviceSessionGuard implements CanActivate {
  constructor(
    @InjectRepository(DeviceSession)
    private readonly deviceSessions: Repository<DeviceSession>,
    @InjectRepository(Membership)
    private readonly memberships: Repository<Membership>,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context
      .switchToHttp()
      .getRequest<DeviceAuthenticatedRequest>();
    const token = this.readBearerToken(request);

    if (!token) {
      throw new UnauthorizedException(SIGNED_OUT_MESSAGE);
    }

    const session = await this.deviceSessions.findOne({
      where: { tokenHash: hashToken(token), revokedAt: IsNull() },
      relations: { organisation: true, device: true },
    });

    // A suspended organisation's sessions are revoked at suspension; this
    // also covers a session issued in the instant around it.
    if (!session || session.organisation.suspendedAt) {
      throw new UnauthorizedException(SIGNED_OUT_MESSAGE);
    }

    // Deactivation revokes sessions by the Device's organisation, which a
    // re-pair into another organisation moves — so a session can outlive
    // its Membership. Checked against the session's own user and org.
    const stillMember = await this.memberships.exists({
      where: {
        userId: session.userId,
        organisationId: session.organisationId,
        status: MembershipStatus.ACTIVE,
      },
    });

    if (!stillMember) {
      throw new UnauthorizedException(SIGNED_OUT_MESSAGE);
    }

    request.deviceId = session.deviceId;
    request.deviceSessionId = session.id;
    request.userId = session.userId;
    request.organisationId = session.organisationId;
    request.devicePlatform = session.device.platform;
    return true;
  }

  private readBearerToken(request: Request): string | null {
    const header = request.headers.authorization;

    if (!header?.startsWith('Bearer ')) {
      return null;
    }

    return header.slice('Bearer '.length).trim() || null;
  }
}
