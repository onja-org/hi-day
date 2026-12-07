import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import type { AuthenticatedRequest } from '../../auth/jwt-auth.guard';
import { JwtAuthGuard } from '../../auth/jwt-auth.guard';
import { RoleGuard } from '../../common/guards/role.guard';
import {
  decodeTimeEntryCursor,
  encodeTimeEntryCursor,
} from '../../common/time-entry-cursor.util';
import { TimeEntrySource } from '../../database/entities/time-entry-source.enum';
import { AnswerCutWhileAwayDto } from '../dto/answer-cut-while-away.dto';
import { CreateManualTimeEntryDto } from '../dto/create-manual-time-entry.dto';
import { CutTimeEntryRangeDto } from '../dto/cut-time-entry-range.dto';
import { DeleteTimeEntryDto } from '../dto/delete-time-entry.dto';
import { SplitTimeEntryDto } from '../dto/split-time-entry.dto';
import { StartTimeEntryDto } from '../dto/start-time-entry.dto';
import { StopTimeEntryDto } from '../dto/stop-time-entry.dto';
import { SwitchTimeEntryDto } from '../dto/switch-time-entry.dto';
import { UpdateTimeEntryDto } from '../dto/update-time-entry.dto';
import type {
  CurrentTimeEntry,
  TimeEntryListItem,
  TimeEntrySummary,
} from '../services/time-entries.service';
import { TimeEntriesService } from '../services/time-entries.service';

export const NEXT_CURSOR_HEADER = 'X-Next-Cursor';

// Not scoped to a :projectId — these act on "whatever the caller's own
// timer is doing" rather than a specific project, so the plain org-member
// RoleGuard (any active Membership) is enough; project access for `switch`
// is checked inside the service itself, same as `start`.
@Controller('organisations/:id/time-entries')
@UseGuards(JwtAuthGuard, RoleGuard)
export class TimeEntriesController {
  constructor(private readonly timeEntriesService: TimeEntriesService) {}

  // `membershipId` is optional and defaults to the caller's own — see
  // TimeEntriesService.list for who's allowed to pass someone else's.
  // `from`/`to` are ISO instants (not bare dates) — the frontend resolves
  // what "today" etc. means in the viewer's own timezone before sending.
  // The body is one page, newest first. When older entries remain, the
  // `X-Next-Cursor` header carries where the next page starts; pass it back
  // as `cursor`. The body stays a plain array so older clients still work.
  @Get()
  async list(
    @Query('membershipId') membershipId: string | undefined,
    @Query('from') from: string | undefined,
    @Query('to') to: string | undefined,
    @Query('cursor') rawCursor: string | undefined,
    @Req() request: AuthenticatedRequest,
    @Res({ passthrough: true }) response: Response,
  ): Promise<TimeEntryListItem[]> {
    const cursor = rawCursor ? decodeTimeEntryCursor(rawCursor) : undefined;
    if (cursor === null) {
      throw new BadRequestException('Invalid cursor.');
    }
    const page = await this.timeEntriesService.listPage(
      request.organisationId!,
      request.userId,
      membershipId,
      from ? new Date(from) : undefined,
      to ? new Date(to) : undefined,
      cursor,
    );
    if (page.nextCursor) {
      response.setHeader(
        NEXT_CURSOR_HEADER,
        encodeTimeEntryCursor(page.nextCursor),
      );
    }
    return page.entries;
  }

  @Get('current')
  current(@Req() request: AuthenticatedRequest): Promise<CurrentTimeEntry> {
    return this.timeEntriesService.currentForAccount(
      request.organisationId!,
      request.userId,
    );
  }

  // The project-less counterparts of ProjectTimeEntriesController's `start`
  // and manual create, for Organisations that don't use Projects. With
  // Projects enabled the service refuses them, so there's one way to track
  // time per Organisation, not two.
  @Post('start')
  async start(
    @Body() dto: StartTimeEntryDto,
    @Req() request: AuthenticatedRequest,
  ): Promise<{ entry: TimeEntrySummary; message: string }> {
    const entry = await this.timeEntriesService.start(
      request.organisationId!,
      request.userId,
      null,
      dto.taskId,
      TimeEntrySource.WEB,
      null,
    );
    return { entry, message: 'Timer started' };
  }

  @Post()
  async createManual(
    @Body() dto: CreateManualTimeEntryDto,
    @Req() request: AuthenticatedRequest,
  ): Promise<{ entry: TimeEntrySummary; message: string }> {
    const entry = await this.timeEntriesService.createManual(
      request.organisationId!,
      request.userId,
      null,
      dto,
    );
    return { entry, message: 'Time entry created' };
  }

  @Post('stop')
  async stop(
    @Body() dto: StopTimeEntryDto,
    @Req() request: AuthenticatedRequest,
  ): Promise<{ entry: TimeEntrySummary; message: string }> {
    // null scopes this to the web's own entry. Stopping a machine's timer
    // is that machine's business — see CONTEXT.md's Time entry.
    const entry = await this.timeEntriesService.stop(
      request.organisationId!,
      request.userId,
      null,
      dto.endedAt ? new Date(dto.endedAt) : undefined,
    );
    return { entry, message: 'Timer stopped' };
  }

  // The answer to the `cutWhileAway` question `current` offers: Keep starts
  // the web timer again from the cut, Discard from when the page came back.
  @Post(':timeEntryId/away-answer')
  async answerCutWhileAway(
    @Param('timeEntryId', ParseUUIDPipe) timeEntryId: string,
    @Body() dto: AnswerCutWhileAwayDto,
    @Req() request: AuthenticatedRequest,
  ): Promise<{ entry: TimeEntrySummary; message: string }> {
    const entry = await this.timeEntriesService.answerCutWhileAway(
      request.organisationId!,
      request.userId,
      timeEntryId,
      dto.answer,
      dto.returnedAt ? new Date(dto.returnedAt) : undefined,
    );
    return { entry, message: 'Timer started' };
  }

  @Patch(':timeEntryId')
  async update(
    @Param('timeEntryId', ParseUUIDPipe) timeEntryId: string,
    @Body() dto: UpdateTimeEntryDto,
    @Req() request: AuthenticatedRequest,
  ): Promise<{ entry: TimeEntrySummary; message: string }> {
    const entry = await this.timeEntriesService.update(
      request.organisationId!,
      request.userId,
      timeEntryId,
      dto,
    );
    return { entry, message: 'Time entry updated' };
  }

  @Post(':timeEntryId/split')
  async split(
    @Param('timeEntryId', ParseUUIDPipe) timeEntryId: string,
    @Body() dto: SplitTimeEntryDto,
    @Req() request: AuthenticatedRequest,
  ): Promise<{
    first: TimeEntrySummary;
    second: TimeEntrySummary;
    message: string;
  }> {
    const { first, second } = await this.timeEntriesService.split(
      request.organisationId!,
      request.userId,
      timeEntryId,
      dto,
    );
    return { first, second, message: 'Time entry split' };
  }

  // Removes a typed range from a stopped entry, or splits it there into
  // three pieces — see TimeEntriesService.cutRange.
  @Post(':timeEntryId/cut')
  async cut(
    @Param('timeEntryId', ParseUUIDPipe) timeEntryId: string,
    @Body() dto: CutTimeEntryRangeDto,
    @Req() request: AuthenticatedRequest,
  ): Promise<{ entries: TimeEntrySummary[]; message: string }> {
    const { entries } = await this.timeEntriesService.cutRange(
      request.organisationId!,
      request.userId,
      timeEntryId,
      dto,
    );
    return {
      entries,
      message:
        dto.mode === 'remove' ? 'Time removed from entry' : 'Time entry split',
    };
  }

  @Delete(':timeEntryId')
  async remove(
    @Param('timeEntryId', ParseUUIDPipe) timeEntryId: string,
    @Body() dto: DeleteTimeEntryDto,
    @Req() request: AuthenticatedRequest,
  ): Promise<{ message: string }> {
    await this.timeEntriesService.remove(
      request.organisationId!,
      request.userId,
      timeEntryId,
      dto,
    );
    return { message: 'Time entry deleted' };
  }

  @Post('switch')
  async switchTo(
    @Body() dto: SwitchTimeEntryDto,
    @Req() request: AuthenticatedRequest,
  ): Promise<{ entry: TimeEntrySummary; message: string }> {
    const entry = await this.timeEntriesService.switchTo(
      request.organisationId!,
      request.userId,
      dto.projectId ?? null,
      dto.taskId,
      TimeEntrySource.WEB,
      null,
    );
    return { entry, message: 'Timer switched' };
  }

  @Post('pause')
  async pause(
    @Req() request: AuthenticatedRequest,
  ): Promise<{ entry: TimeEntrySummary; message: string }> {
    const entries = await this.timeEntriesService.setPausedForAccount(
      request.organisationId!,
      request.userId,
      true,
    );
    return { entry: entries[0], message: 'Timer paused' };
  }

  @Post('resume')
  async resume(
    @Req() request: AuthenticatedRequest,
  ): Promise<{ entry: TimeEntrySummary; message: string }> {
    const entries = await this.timeEntriesService.setPausedForAccount(
      request.organisationId!,
      request.userId,
      false,
    );
    return { entry: entries[0], message: 'Timer resumed' };
  }
}
