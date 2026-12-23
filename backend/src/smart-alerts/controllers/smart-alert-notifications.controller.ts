import {
  Body,
  Controller,
  DefaultValuePipe,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { AuthenticatedRequest } from '../../auth/jwt-auth.guard';
import { JwtAuthGuard } from '../../auth/jwt-auth.guard';
import { RoleGuard } from '../../common/guards/role.guard';
import {
  MarkNotificationLinesDto,
  NotificationLinesDto,
} from '../dto/notification-lines.dto';
import {
  SmartAlertNotificationsService,
  type NotificationDetail,
  type NotificationList,
} from '../services/smart-alert-notifications.service';

/**
 * The caller's own notification bell in this Organisation. Any active
 * member may ask — no role required — and only ever gets their own; people
 * who are sent no smart alerts simply have none.
 */
@Controller('organisations/:id/notifications')
@UseGuards(JwtAuthGuard, RoleGuard)
export class SmartAlertNotificationsController {
  constructor(
    private readonly notificationsService: SmartAlertNotificationsService,
  ) {}

  @Get()
  list(
    @Req() request: AuthenticatedRequest,
    @Query('limit', new DefaultValuePipe(5), ParseIntPipe) limit: number,
  ): Promise<NotificationList> {
    return this.notificationsService.listOwn(
      request.organisationId!,
      request.userId,
      limit,
    );
  }

  @Post('read')
  @HttpCode(204)
  markAllRead(@Req() request: AuthenticatedRequest): Promise<void> {
    return this.notificationsService.markAllRead(
      request.organisationId!,
      request.userId,
    );
  }

  /** Clears the caller's bell. */
  @Delete()
  @HttpCode(204)
  clearAll(@Req() request: AuthenticatedRequest): Promise<void> {
    return this.notificationsService.clearAll(
      request.organisationId!,
      request.userId,
    );
  }

  @Get(':notificationId')
  get(
    @Req() request: AuthenticatedRequest,
    @Param('notificationId', ParseUUIDPipe) notificationId: string,
  ): Promise<NotificationDetail> {
    return this.notificationsService.getOwn(
      request.organisationId!,
      request.userId,
      notificationId,
    );
  }

  /** Marks some people in it read or unread. */
  @Post(':notificationId/flags/read')
  @HttpCode(204)
  markLines(
    @Req() request: AuthenticatedRequest,
    @Param('notificationId', ParseUUIDPipe) notificationId: string,
    @Body() dto: MarkNotificationLinesDto,
  ): Promise<void> {
    return this.notificationsService.markLines(
      request.organisationId!,
      request.userId,
      notificationId,
      dto.flagIds,
      dto.read,
    );
  }

  /** Deletes some people from it, for the caller only. */
  @Post(':notificationId/flags/remove')
  @HttpCode(204)
  removeLines(
    @Req() request: AuthenticatedRequest,
    @Param('notificationId', ParseUUIDPipe) notificationId: string,
    @Body() dto: NotificationLinesDto,
  ): Promise<void> {
    return this.notificationsService.removeLines(
      request.organisationId!,
      request.userId,
      notificationId,
      dto.flagIds,
    );
  }

  @Post(':notificationId/read')
  @HttpCode(204)
  markRead(
    @Req() request: AuthenticatedRequest,
    @Param('notificationId', ParseUUIDPipe) notificationId: string,
  ): Promise<void> {
    return this.notificationsService.markRead(
      request.organisationId!,
      request.userId,
      notificationId,
    );
  }
}
