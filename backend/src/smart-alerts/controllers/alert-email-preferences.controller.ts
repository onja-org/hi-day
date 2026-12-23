import { Body, Controller, Get, Patch, Req, UseGuards } from '@nestjs/common';
import type { AuthenticatedRequest } from '../../auth/jwt-auth.guard';
import { JwtAuthGuard } from '../../auth/jwt-auth.guard';
import { RoleGuard } from '../../common/guards/role.guard';
import { UpdateAlertEmailPreferenceDto } from '../dto/update-alert-email-preference.dto';
import {
  AlertEmailPreferencesService,
  type AlertEmailPreference,
} from '../services/alert-email-preferences.service';

/**
 * The caller's own morning alert email in this Organisation. Any active
 * member may ask — no role required — and only ever about their own
 * Membership; it reports `available: false` to anyone it isn't sent to.
 */
@Controller('organisations/:id/smart-alerts/email/me')
@UseGuards(JwtAuthGuard, RoleGuard)
export class AlertEmailPreferencesController {
  constructor(
    private readonly preferencesService: AlertEmailPreferencesService,
  ) {}

  @Get()
  get(@Req() request: AuthenticatedRequest): Promise<AlertEmailPreference> {
    return this.preferencesService.getOwn(
      request.organisationId!,
      request.userId,
    );
  }

  @Patch()
  update(
    @Body() dto: UpdateAlertEmailPreferenceDto,
    @Req() request: AuthenticatedRequest,
  ): Promise<AlertEmailPreference> {
    return this.preferencesService.setOwn(
      request.organisationId!,
      request.userId,
      dto.enabled,
    );
  }
}
