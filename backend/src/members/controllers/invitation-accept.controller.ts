import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { SkipThrottle, Throttle, ThrottlerGuard } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { TwoFactorLoginDto } from '../../auth/dto/two-factor-login.dto';
import { AcceptInvitationDto } from '../dto/accept-invitation.dto';
import type { InvitationPreview } from '../services/invitations.service';
import { InvitationsService } from '../services/invitations.service';

const TOKEN_THROTTLE_TTL_MS = 15 * 60 * 1000;
// Anonymous, token-guessing-facing routes — coarse defense-in-depth on top
// of the token's own 256-bit entropy. Per invitation token, so one invitee
// working through their own link can't lock out every other invitee.
const TOKEN_THROTTLE_LIMIT = 10;
// Volume across all tokens at once, which is all a per-IP key can mean here.
const GLOBAL_THROTTLE_LIMIT = 300;

@Controller('invitations')
@UseGuards(ThrottlerGuard)
@Throttle({
  default: { limit: GLOBAL_THROTTLE_LIMIT, ttl: TOKEN_THROTTLE_TTL_MS },
  token: { limit: TOKEN_THROTTLE_LIMIT, ttl: TOKEN_THROTTLE_TTL_MS },
})
// `invite` keys on the authenticated inviter; nobody here is signed in yet.
@SkipThrottle({ invite: true, email: true })
export class InvitationAcceptController {
  constructor(private readonly invitationsService: InvitationsService) {}

  @Get(':token')
  preview(@Param('token') token: string): Promise<InvitationPreview> {
    return this.invitationsService.getPreview(token);
  }

  @Post(':token/accept')
  @HttpCode(200)
  accept(
    @Param('token') token: string,
    @Body() dto: AcceptInvitationDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<{ message: string; twoFactorRequired?: true }> {
    return this.invitationsService.accept(token, dto, request, response);
  }

  /** The code step after a password, for an account with two-step login on. */
  @Post(':token/accept/two-factor')
  @HttpCode(200)
  acceptWithTwoFactor(
    @Param('token') token: string,
    @Body() dto: TwoFactorLoginDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<{ message: string }> {
    return this.invitationsService.acceptWithTwoFactor(
      token,
      dto,
      request,
      response,
    );
  }
}
