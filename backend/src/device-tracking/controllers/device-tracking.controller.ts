import { ConfigService } from '@nestjs/config';
import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpException,
  Logger,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { DeviceAuthenticatedRequest } from '../../devices/device-session.guard';
import { DeviceSessionGuard } from '../../devices/device-session.guard';
import type { Membership } from '../../database/entities/membership.entity';
import { DeviceProjectMemberGuard } from '../../devices/guards/device-project-member.guard';
import { SubmitConsentDto } from '../../disclosure/dto/submit-consent.dto';
import type { ConsentStatus } from '../../disclosure/services/disclosure.service';
import { DisclosureService } from '../../disclosure/services/disclosure.service';
import { timerSourceFor } from '../../devices/timer-source';
import type { ProjectListItem } from '../../projects/services/projects.service';
import { ProjectsService } from '../../projects/services/projects.service';
import { ProjectsEnabledGuard } from '../../projects/guards/projects-enabled.guard';
import { StartTimeEntryDto } from '../../time-entries/dto/start-time-entry.dto';
import { StopTimeEntryDto } from '../../time-entries/dto/stop-time-entry.dto';
import { PauseTimeEntryDto } from '../../time-entries/dto/pause-time-entry.dto';
import { SwitchTimeEntryDto } from '../../time-entries/dto/switch-time-entry.dto';
import type {
  CurrentTimeEntry,
  TimeEntryListItem,
  TimeEntrySummary,
} from '../../time-entries/services/time-entries.service';
import { TimeEntriesService } from '../../time-entries/services/time-entries.service';
import type { ProjectTasksList } from '../../tasks/services/tasks.service';
import { TasksService } from '../../tasks/services/tasks.service';
import { AppEventsService } from '../../app-events/services/app-events.service';
import { ActivitySamplesService } from '../../activity-samples/services/activity-samples.service';
import { CreateActivitySamplesBatchDto } from '../../activity-samples/dto/create-activity-samples-batch.dto';
import { CreateAppEventsBatchDto } from '../../app-events/dto/create-app-events-batch.dto';
import type { CaptureSettings } from '../../organisations/capture-settings';
import type { TrackingReminderSettings } from '../../organisations/tracking-reminders';
import type { IdlePolicy } from '../../organisations/idle-policy';
import { OrganisationsService } from '../../organisations/services/organisations.service';
import {
  JobSitesService,
  type JobSiteSummary,
} from '../../organisations/services/job-sites.service';
import { SyncUrlSessionsDto } from '../../url-sessions/dto/sync-url-sessions.dto';
import type { SyncResult } from '../../url-sessions/services/url-sessions.service';
import { UrlSessionsService } from '../../url-sessions/services/url-sessions.service';
import { CreateScreenshotDto } from '../../screenshots/dto/create-screenshot.dto';
import { RequestScreenshotUploadUrlDto } from '../../screenshots/dto/request-screenshot-upload-url.dto';
import { ScreenshotsService } from '../../screenshots/services/screenshots.service';

/**
 * The desktop agent's own read/write surface for time tracking — mirrors
 * the web routes under `organisations/:id/...` one-for-one (same
 * ProjectsService/TasksService/TimeEntriesService underneath, so the two
 * surfaces can never disagree about what's allowed), but authenticated by
 * the device's bearer token instead of a user's JWT+cookie, and with the
 * organisation implied by the device session rather than a route param.
 */
@Controller('device')
@UseGuards(DeviceSessionGuard)
export class DeviceTrackingController {
  private readonly logger = new Logger(DeviceTrackingController.name);

  constructor(
    private readonly projectsService: ProjectsService,
    private readonly tasksService: TasksService,
    private readonly timeEntriesService: TimeEntriesService,
    private readonly organisationsService: OrganisationsService,
    private readonly jobSitesService: JobSitesService,
    private readonly urlSessionsService: UrlSessionsService,
    private readonly appEventsService: AppEventsService,
    private readonly activitySamplesService: ActivitySamplesService,
    private readonly screenshotsService: ScreenshotsService,
    private readonly disclosureService: DisclosureService,
    private readonly configService: ConfigService,
  ) {}

  /**
   * Logs a timer action the server refused, then refuses it as before. The
   * agent tells the person the time could not be saved; without this the
   * server kept no trace of which device, entry and operation it was, or
   * why. Server faults (5xx) are not refusals, and are logged elsewhere.
   */
  private async refusalLogged<T>(
    action: string,
    request: DeviceAuthenticatedRequest,
    details: Record<string, string | null | undefined>,
    run: () => Promise<T>,
  ): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof HttpException && error.getStatus() < 500) {
        const fields = Object.entries({
          org: request.organisationId,
          device: request.deviceId,
          ...details,
          status: String(error.getStatus()),
        })
          .filter(([, value]) => value !== undefined && value !== null)
          .map(([key, value]) => `${key}=${value}`)
          .join(' ');
        this.logger.warn(
          `[device-timer] ${action} refused ${fields}: ${error.message}`,
        );
      }
      throw error;
    }
  }

  /**
   * The Organisation's Job sites, for a phone's arrival and departure
   * reminders (ADR-0042) — empty while location tracking is off, so a phone
   * never watches places it has no business watching.
   */
  @Get('job-sites')
  async jobSites(
    @Req() request: DeviceAuthenticatedRequest,
  ): Promise<JobSiteSummary[]> {
    if (
      !(await this.jobSitesService.isTrackingLocation(request.organisationId))
    ) {
      return [];
    }
    return this.jobSitesService.list(request.organisationId);
  }

  @Get('idle-policy')
  idlePolicy(@Req() request: DeviceAuthenticatedRequest): Promise<IdlePolicy> {
    return this.organisationsService.getIdlePolicy(request.organisationId);
  }

  /**
   * Reminders ride along on the settings poll the agent already runs,
   * alongside `consent`, rather than adding a second loop — they are not
   * capture, so they stay a sibling key rather than joining CaptureSettings.
   */
  /** Whether this device offers a Project picker at all, or just a timer. */
  @Get('projects-setting')
  async projectsSetting(
    @Req() request: DeviceAuthenticatedRequest,
  ): Promise<{ projectsEnabled: boolean }> {
    return {
      projectsEnabled: await this.organisationsService.getProjectsEnabled(
        request.organisationId,
        request.userId,
      ),
    };
  }

  /**
   * `webAppUrl` rides along here rather than on an endpoint of its own,
   * the way `reminders` already does: the agent polls this every 15s and
   * needs somewhere to send people for the dashboard. It is the same
   * `FRONTEND_URL` the pairing links are built from, so the agent carries
   * no address of its own and a move to a new domain reaches every device
   * without a desktop release.
   */
  @Get('capture-settings')
  async captureSettings(@Req() request: DeviceAuthenticatedRequest): Promise<
    CaptureSettings & {
      consent: { required: boolean };
      reminders: TrackingReminderSettings;
      webAppUrl: string;
      isAdmin: boolean;
    }
  > {
    const [captureSettings, reminders, isAdmin] = await Promise.all([
      this.organisationsService.getCaptureSettings(
        request.organisationId,
        request.userId,
      ),
      this.organisationsService.getTrackingReminders(request.organisationId),
      this.organisationsService.isAdmin(request.organisationId, request.userId),
    ]);
    const consentStatus = await this.resolveConsentStatus(
      request,
      captureSettings,
    );
    return {
      ...captureSettings,
      consent: { required: consentStatus.required },
      reminders,
      webAppUrl: this.configService.getOrThrow<string>('FRONTEND_URL'),
      // Lets a phone offer admin-only links (Delete account) to admins only.
      isAdmin,
    };
  }

  /**
   * The current disclosure text to show the device's user, if any — purely
   * informational (see docs/adr/0015-...): capture is never blocked on
   * whether this has been acknowledged. Returns `disclosureVersionId: null`
   * when there's nothing to show (no capture enabled, a capture-enabled org
   * that hasn't published text yet, or no active membership right now — see
   * `resolveConsentStatus` below).
   */
  @Get('disclosure')
  disclosure(
    @Req() request: DeviceAuthenticatedRequest,
  ): Promise<ConsentStatus> {
    return this.resolveConsentStatus(request);
  }

  @Post('consent')
  async submitConsent(
    @Body() dto: SubmitConsentDto,
    @Req() request: DeviceAuthenticatedRequest,
  ): Promise<void> {
    const membership = await this.disclosureService.resolveActiveMembership(
      request.organisationId,
      request.userId,
    );
    await this.disclosureService.recordConsent(
      request.organisationId,
      membership.id,
      request.deviceId,
      membership.disclosureRegion,
      dto.disclosureVersionId,
      dto.decision,
      request.userId,
    );
  }

  /**
   * A Membership can go inactive (e.g. just deactivated) before its
   * Device's session is revoked — there's no push channel, so the device
   * only learns this the next time it happens to call the backend (see
   * CONTEXT.md's Device entry). Rather than let that turn into a hard 403
   * on these two read-only status endpoints (`capture-settings` previously
   * always returned 200 for any valid device session; `disclosure` is new
   * but should behave the same way for consistency), treat "no active
   * membership right now" the same as "nothing to consent to right now" —
   * the capture loop has nothing to attribute samples to in that state
   * anyway.
   */
  private async resolveConsentStatus(
    request: DeviceAuthenticatedRequest,
    captureSettings?: CaptureSettings,
  ): Promise<ConsentStatus> {
    let membership: Membership;
    try {
      membership = await this.disclosureService.resolveActiveMembership(
        request.organisationId,
        request.userId,
      );
    } catch (error) {
      if (error instanceof ForbiddenException) {
        return { required: false, disclosureVersionId: null, text: null };
      }
      throw error;
    }

    return this.disclosureService.getConsentStatus(
      request.organisationId,
      membership.disclosureRegion,
      request.deviceId,
      captureSettings,
    );
  }

  @Post('app-events')
  async recordAppEvents(
    @Body() dto: CreateAppEventsBatchDto,
    @Req() request: DeviceAuthenticatedRequest,
  ): Promise<void> {
    await this.appEventsService.recordBatch(
      request.organisationId,
      request.userId,
      request.deviceId,
      dto.events,
    );
  }

  @Post('activity-samples')
  async recordActivitySamples(
    @Body() dto: CreateActivitySamplesBatchDto,
    @Req() request: DeviceAuthenticatedRequest,
  ): Promise<void> {
    await this.activitySamplesService.recordBatch(
      request.organisationId,
      request.userId,
      request.deviceId,
      dto.samples,
    );
  }

  @Post('screenshots/upload-url')
  requestScreenshotUploadUrl(
    @Body() dto: RequestScreenshotUploadUrlDto,
    @Req() request: DeviceAuthenticatedRequest,
  ): Promise<{ uploadUrl: string; storageKey: string }> {
    return this.screenshotsService.requestUploadUrl(
      request.organisationId,
      request.deviceId,
      dto.capturedAt,
    );
  }

  @Post('screenshots')
  async recordScreenshot(
    @Body() dto: CreateScreenshotDto,
    @Req() request: DeviceAuthenticatedRequest,
  ): Promise<void> {
    await this.screenshotsService.recordScreenshot(
      request.organisationId,
      request.userId,
      request.deviceId,
      dto.storageKey,
      dto.capturedAt,
    );
  }

  @Get('projects')
  listProjects(
    @Req() request: DeviceAuthenticatedRequest,
  ): Promise<ProjectListItem[]> {
    return this.projectsService.listForTimeTracking(
      request.organisationId,
      request.userId,
    );
  }

  @Get('projects/:projectId/tasks')
  @UseGuards(ProjectsEnabledGuard, DeviceProjectMemberGuard)
  listTasks(
    @Param('projectId') projectId: string,
    @Req() request: DeviceAuthenticatedRequest,
  ): Promise<ProjectTasksList> {
    return this.tasksService.list(
      request.organisationId,
      projectId,
      request.userId,
    );
  }

  @Post('projects/:projectId/time-entries/start')
  @UseGuards(ProjectsEnabledGuard, DeviceProjectMemberGuard)
  start(
    @Param('projectId') projectId: string,
    @Body() dto: StartTimeEntryDto,
    @Req() request: DeviceAuthenticatedRequest,
  ): Promise<TimeEntrySummary> {
    return this.refusalLogged(
      'start',
      request,
      { project: projectId, task: dto.taskId, op: dto.opId, at: dto.startedAt },
      async () =>
        this.timeEntriesService.start(
          request.organisationId,
          request.userId,
          projectId,
          dto.taskId,
          timerSourceFor(request.devicePlatform),
          request.deviceId,
          dto.startedAt ? new Date(dto.startedAt) : undefined,
          {
            operationId: dto.opId,
            idleSeconds: dto.idleSeconds,
            location: await this.jobSitesService.stampFor(
              request.organisationId,
              dto.location,
            ),
          },
        ),
    );
  }

  @Post('time-entries/start')
  startWithoutProject(
    @Body() dto: StartTimeEntryDto,
    @Req() request: DeviceAuthenticatedRequest,
  ): Promise<TimeEntrySummary> {
    return this.refusalLogged(
      'start',
      request,
      { task: dto.taskId, op: dto.opId, at: dto.startedAt },
      async () =>
        this.timeEntriesService.start(
          request.organisationId,
          request.userId,
          null,
          dto.taskId,
          timerSourceFor(request.devicePlatform),
          request.deviceId,
          dto.startedAt ? new Date(dto.startedAt) : undefined,
          {
            operationId: dto.opId,
            idleSeconds: dto.idleSeconds,
            location: await this.jobSitesService.stampFor(
              request.organisationId,
              dto.location,
            ),
          },
        ),
    );
  }

  @Post('time-entries/stop')
  stop(
    @Body() dto: StopTimeEntryDto,
    @Req() request: DeviceAuthenticatedRequest,
  ): Promise<TimeEntrySummary> {
    return this.refusalLogged(
      'stop',
      request,
      { entry: dto.entryId, op: dto.opId, at: dto.endedAt },
      async () =>
        this.timeEntriesService.stop(
          request.organisationId,
          request.userId,
          request.deviceId,
          dto.endedAt ? new Date(dto.endedAt) : undefined,
          {
            operationId: dto.opId,
            entryId: dto.entryId,
            location: await this.jobSitesService.stampFor(
              request.organisationId,
              dto.location,
            ),
            stopReason: dto.reason,
          },
        ),
    );
  }

  @Post('time-entries/switch')
  switchTo(
    @Body() dto: SwitchTimeEntryDto,
    @Req() request: DeviceAuthenticatedRequest,
  ): Promise<TimeEntrySummary> {
    return this.refusalLogged(
      'switch',
      request,
      {
        project: dto.projectId,
        task: dto.taskId,
        stopOp: dto.stopOpId,
        startOp: dto.startOpId,
      },
      () =>
        this.timeEntriesService.switchTo(
          request.organisationId,
          request.userId,
          dto.projectId ?? null,
          dto.taskId,
          timerSourceFor(request.devicePlatform),
          request.deviceId,
          { stopOperationId: dto.stopOpId, startOperationId: dto.startOpId },
        ),
    );
  }

  @Get('time-entries/current')
  current(
    @Req() request: DeviceAuthenticatedRequest,
  ): Promise<CurrentTimeEntry> {
    return this.timeEntriesService.current(
      request.organisationId,
      request.userId,
      request.deviceId,
    );
  }

  @Post('time-entries/pause')
  pause(
    @Body() dto: PauseTimeEntryDto,
    @Req() request: DeviceAuthenticatedRequest,
  ): Promise<TimeEntrySummary> {
    return this.refusalLogged('pause', request, { op: dto.opId }, () =>
      this.timeEntriesService.pause(
        request.organisationId,
        request.userId,
        request.deviceId,
        { operationId: dto.opId, stopReason: dto.reason },
      ),
    );
  }

  @Post('time-entries/resume')
  resume(
    @Req() request: DeviceAuthenticatedRequest,
  ): Promise<TimeEntrySummary> {
    return this.timeEntriesService.resume(
      request.organisationId,
      request.userId,
      request.deviceId,
    );
  }

  /**
   * The agent's entries in a window, for today's per-Project totals.
   * Switching Projects ends the previous entry (only one may be open at a
   * time), so without these totals the timer would appear to reset whenever
   * someone returned to a Project.
   *
   * `from`/`to` are caller-resolved instants, so "today" is the machine's
   * local day, not the server's.
   */
  /**
   * The baseline the agent ticks its running entries up from: time worked in
   * the window beyond what the open entries cover, shared stretches counted
   * once. Summing `list`'s durations instead would double the time the web
   * and a Device both tracked.
   */
  @Get('time-entries/totals')
  totals(
    @Query('from') from: string,
    @Query('to') to: string,
    @Req() request: DeviceAuthenticatedRequest,
  ): ReturnType<TimeEntriesService['completedWorkedTotals']> {
    return this.timeEntriesService.completedWorkedTotals(
      request.organisationId,
      request.userId,
      new Date(from),
      new Date(to),
      request.deviceId,
    );
  }

  @Get('time-entries')
  list(
    @Query('from') from: string | undefined,
    @Query('to') to: string | undefined,
    @Req() request: DeviceAuthenticatedRequest,
  ): Promise<TimeEntryListItem[]> {
    return this.timeEntriesService.list(
      request.organisationId,
      request.userId,
      undefined,
      from ? new Date(from) : undefined,
      to ? new Date(to) : undefined,
    );
  }

  @Post('url-sessions/sync')
  syncUrlSessions(
    @Body() dto: SyncUrlSessionsDto,
    @Req() request: DeviceAuthenticatedRequest,
  ): Promise<SyncResult> {
    return this.urlSessionsService.sync(
      request.organisationId,
      request.userId,
      request.deviceId,
      dto.sessions,
    );
  }
}
