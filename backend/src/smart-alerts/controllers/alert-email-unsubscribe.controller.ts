import { Body, Controller, HttpCode, Post, UseGuards } from '@nestjs/common';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import {
  GLOBAL_UNSUBSCRIBE_THROTTLE_LIMIT,
  UNSUBSCRIBE_THROTTLE_LIMIT,
  UNSUBSCRIBE_THROTTLE_TTL_MS,
} from '../../summary-emails/controllers/summary-email-unsubscribe.controller';
import { UnsubscribeAlertEmailDto } from '../dto/unsubscribe-alert-email.dto';
import { AlertEmailPreferencesService } from '../services/alert-email-preferences.service';

/**
 * Deliberately outside the auth guards: the link in the alert email must
 * work without signing in. The signed token stands in for a session, and
 * it can only switch the alert email off. Throttled like the summary
 * email's link, through the same (global) throttler and limits.
 */
@Controller('smart-alerts/unsubscribe')
export class AlertEmailUnsubscribeController {
  constructor(
    private readonly preferencesService: AlertEmailPreferencesService,
  ) {}

  @Post()
  @HttpCode(200)
  @UseGuards(ThrottlerGuard)
  @Throttle({
    default: {
      limit: GLOBAL_UNSUBSCRIBE_THROTTLE_LIMIT,
      ttl: UNSUBSCRIBE_THROTTLE_TTL_MS,
    },
    unsubscribe: {
      limit: UNSUBSCRIBE_THROTTLE_LIMIT,
      ttl: UNSUBSCRIBE_THROTTLE_TTL_MS,
    },
  })
  unsubscribe(
    @Body() dto: UnsubscribeAlertEmailDto,
  ): Promise<{ organisationName: string }> {
    return this.preferencesService.unsubscribe(dto.token);
  }
}
