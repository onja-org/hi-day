import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { Cron, CronExpression } from '@nestjs/schedule';
import {
  And,
  Between,
  DataSource,
  EntityManager,
  Equal,
  type FindOptionsWhere,
  In,
  IsNull,
  LessThan,
  LessThanOrEqual,
  MoreThan,
  MoreThanOrEqual,
  Not,
  Raw,
  Repository,
} from 'typeorm';
import { AuditLogService } from '../../audit-log/services/audit-log.service';
import { CaptureCleanupService } from '../../captures/services/capture-cleanup.service';
import { isValidTimezone } from '../../common/timezone.util';
import type { PrunedCaptures } from '../../captures/services/capture-cleanup.service';
import {
  inputCountsIn,
  inputCountsOf,
  InputCounts,
} from '../../common/input-counts.util';
import { TimeEntryCoverageWindow } from '../../common/time-entry-coverage.util';
import type { TimeEntryCursor } from '../../common/time-entry-cursor.util';
import { attributeProjectSeconds } from '../../common/project-attribution.util';
import {
  activeIntervals,
  gapsWithin,
  groupPausesByEntry,
  unionActiveSeconds,
  unionSeconds,
} from '../../common/time-entry-union.util';
import type {
  ProjectInterval as SlotProjectInterval,
  SamplePeriod as SlotSamplePeriod,
} from '../../screenshots/screenshot-slots.util';
import { Membership } from '../../database/entities/membership.entity';
import { canViewMembership } from '../../common/membership-visibility.util';
import { actsAsManager } from '../../common/manager-scope.util';
import type { WeekStart } from '../../organisations/company-profile';
import {
  startOfDayInZone as startOfDateKeyInZone,
  weekStartOfKey,
  zonedParts,
} from '../../common/zoned-time.util';
import {
  DEFAULT_ALLOWED_APPS,
  isTimerSourceAllowed,
} from '../../organisations/allowed-apps';
import type { AllowedApps } from '../../organisations/allowed-apps';
import {
  DAY_LABELS,
  DEFAULT_WORK_TIME_LIMITS,
} from '../../organisations/work-time-limits';
import type { WorkTimeLimits } from '../../organisations/work-time-limits';
import { DEFAULT_IDLE_POLICY } from '../../organisations/idle-policy';
import { Organisation } from '../../database/entities/organisation.entity';
import {
  DEFAULT_TIMESHEET_MODIFY_TIME,
  DEFAULT_TIMESHEET_REQUIRE_REASON,
} from '../../organisations/timesheet-settings';
import type { TimesheetModifyTime } from '../../organisations/timesheet-settings';
import { MembershipRole } from '../../database/entities/membership-role.enum';
import { MembershipStatus } from '../../database/entities/membership-status.enum';
import { Project } from '../../database/entities/project.entity';
import { ProjectColour } from '../../database/entities/project-colour.enum';
import { ProjectMembership } from '../../database/entities/project-membership.entity';
import {
  isTimeTrackingRole,
  ProjectMembershipRole,
} from '../../database/entities/project-membership-role.enum';
import { ProjectTeam } from '../../database/entities/project-team.entity';
import { Task } from '../../database/entities/task.entity';
import { TimeEntry } from '../../database/entities/time-entry.entity';
import { TimeEntryPause } from '../../database/entities/time-entry-pause.entity';
import { ActivitySample } from '../../database/entities/activity-sample.entity';
import { Device } from '../../database/entities/device.entity';
import { DevicePlatform } from '../../database/entities/device-platform.enum';
import { TimeEntrySource } from '../../database/entities/time-entry-source.enum';
import { TimeEntryType } from '../../database/entities/time-entry-type.enum';
import { resolveProjectsEnabled } from '../../organisations/projects-setting';
import { resolveActivityTrackingEnabled } from '../../organisations/capture-settings';
import { hasTeamProjectAccess } from '../../projects/team-project-access.util';
import { CreateManualTimeEntryDto } from '../dto/create-manual-time-entry.dto';
import { CutTimeEntryRangeDto } from '../dto/cut-time-entry-range.dto';
import { DeleteTimeEntryDto } from '../dto/delete-time-entry.dto';
import { SplitTimeEntryDto } from '../dto/split-time-entry.dto';
import { UpdateTimeEntryDto } from '../dto/update-time-entry.dto';
import { locationColumns, readLocation } from '../entry-location';
import type { LocationStamp } from '../../organisations/location-tracking';
import { dateKeyInZone } from '../../common/calendar-week.util';
import type { IdlePolicy } from '../../organisations/idle-policy';
import { cleanStopReason, type StopReason } from '../stop-reason';

const ORG_WIDE_ROLES = [MembershipRole.ADMIN, MembershipRole.MANAGER];

/** Whether this caller can reach anybody else's timesheet at all — the
 * cheap check before looking a target up, so a 404 never says whether an
 * id exists. */
function canSeeAnyone(membership: Membership): boolean {
  return membership.role === MembershipRole.ADMIN || actsAsManager(membership);
}

// One page of a timesheet listing. Callers that need a whole range (reports,
// a week's totals) follow `nextCursor` — see listAllInRange — rather than
// trusting one page to hold everything.
const LIST_LIMIT = 200;

// Caps splitRunningEntriesAcrossDayBoundary's hourly scan, same reasoning as
// ScreenshotsService.deleteExpired's own RETENTION_CLEANUP_BATCH_SIZE — this
// query isn't paired with a membershipId like everything else here, so it's
// the one query in this service that scans across every org at once.
const DAY_BOUNDARY_SPLIT_BATCH_SIZE = 200;

// How many times a merge looks again for entries its grown span now reaches.
// Each round can only add entries inside one person's day, so this is a
// backstop against a runaway loop, not a limit anyone should meet.
const MERGE_MAX_ROUNDS = 10;

/**
 * How long a Device or a browser may go unheard before its running timer is
 * treated as abandoned. Generous on purpose: the entry is ended at
 * `lastSeenAt` whatever the wait, so a longer grace costs no accuracy and
 * buys immunity from a dropped wifi connection closing a timer somebody is
 * still using.
 */
const ABANDONED_TIMER_GRACE_MS = 30 * 60 * 1000;

/**
 * How often a web timer's `lastSeenAt` is rewritten. The browser polls every
 * 15s, and a write per poll buys nothing against a 30-minute grace.
 */
const WEB_HEARTBEAT_INTERVAL_MS = 60 * 1000;

const ABANDONED_ENTRY_BATCH_SIZE = 200;

/**
 * Devices whose silence is not a sign their person stopped: the OS suspends
 * the app in the background. Their timers are never closed as abandoned.
 */
const MOBILE_DEVICE_PLATFORMS = [DevicePlatform.IOS, DevicePlatform.ANDROID];

/**
 * How far back a Device may date a start it is only now reporting. An
 * agent that was offline replays what it queued, so a backdated start is
 * ordinary rather than suspect — but a machine whose clock is wrong (or
 * has been set wrong) would otherwise write hours into any month it
 * liked, and these rows feed payroll.
 *
 * Deliberately generous, and deliberately not the agent's own 7-day
 * capture cutoff: somebody genuinely away from a connection for weeks
 * should get their hours, and refusing them punishes the person for their
 * internet (see docs/adr/0025-...). Unlike a future timestamp, which
 * `resolveStartedAt` quietly moves to "now", one past this is rejected —
 * clamping a month-old start to the floor would invent a month-long entry
 * rather than correct a small error.
 */
const MAX_DEVICE_BACKDATE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * The least lateness `TimeEntry.reportedLateSeconds` records. Below it, a
 * late report is a dropped connection or a slow answer to the idle prompt,
 * not something an admin needs to look at. Raised to the organisation's
 * idle threshold when that is longer, because coming back from a short
 * sleep resumes the timer from the last input, up to that far back, with
 * the Device online the whole time.
 */
const LATE_REPORT_FLOOR_MS = 15 * 60 * 1000;

/** Postgres's unique-violation SQLSTATE, as TypeORM surfaces it. */
function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { driverError?: { code?: string } }).driverError?.code === '23505'
  );
}

/** One member's entries, pauses and samples over a window — see `timelineWindow`. */
export interface TimelineWindow {
  entries: TimeEntry[];
  pausesByEntry: Map<string, TimeEntryPause[]>;
  samples: SlotSamplePeriod[];
}

export interface TimeEntrySummary {
  id: string;
  membershipId: string;
  /** `null` when the Organisation doesn't track time against Projects. */
  projectId: string | null;
  taskId: string | null;
  startedAt: Date;
  endedAt: Date | null;
  source: TimeEntrySource;
  deviceId: string | null;
  /**
   * Non-null while the entry has an open `TimeEntryPause` span — the instant
   * that pause began. Clients freeze the elapsed-time display at
   * `pausedAt - startedAt - pausedSeconds` rather than continuing to tick.
   */
  pausedAt: Date | null;
  /** Total seconds paused so far, across every *closed* pause span. */
  pausedSeconds: number;
}

export interface PauseSpan {
  pausedAt: Date;
  /** null while this particular span is still open (currently paused). */
  resumedAt: Date | null;
}

export interface TimeEntryListPage {
  entries: TimeEntryListItem[];
  /** Where the next (older) page starts; null on the last page. */
  nextCursor: TimeEntryCursor | null;
}

/** What one entry's activity samples add up to. */
interface EntryActivity {
  percentage: number;
  coveredSeconds: number;
  inputCounts: InputCounts | null;
}

export interface TimeEntryListItem extends TimeEntrySummary {
  projectName: string | null;
  projectColour: ProjectColour | null;
  taskName: string | null;
  /** Whose hours these are, for naming them in confirmations. `memberName`
   * is null when the User never set one — fall back to the email. */
  memberName: string | null;
  memberEmail: string | null;
  /** What kind of time this is — see `TimeEntryType`. */
  type: TimeEntryType;
  /**
   * Keyboard/mouse activity across the entry, 0-100, or null when no
   * activity sample covers it — an agent that never reported, time tracked
   * before this existed, or a timer whose first 10-minute period hasn't
   * closed yet. Weighted by how much of each 10-minute sample actually
   * falls inside the entry, so a sample half outside it counts half.
   *
   * A running entry reports what has been measured so far; only measured
   * time is averaged, so it says nothing about *how much* of the entry it
   * describes — read it with the two figures below.
   */
  activePercentage: number | null;
  /**
   * What the percentage covers, against what could have been measured (the
   * span to now for a running entry, pauses and kept idle time excluded).
   * They diverge when recording was switched on part-way, an agent dropped
   * out, a machine was swapped, or the times were edited outward — and a
   * bare "90%" over the last 10 of 50 minutes reads as a claim about all 50.
   */
  activityCoveredSeconds: number | null;
  activityMeasurableSeconds: number | null;
  /**
   * Keystrokes, mouse clicks and pointer travel over the measured part of
   * the entry, shared out of each sample by overlap like the percentage.
   * `null` when nothing measured could count them — "not available", never
   * 0 (Wayland, a missing macOS permission, a blocked hook, an older agent).
   */
  inputCounts: InputCounts | null;
  /**
   * Whether activity is being recorded for this entry's member *right now*
   * (the "Record activity" setting, their override else the org default).
   * Lets the timesheet say why a null `activePercentage` is blank —
   * "Activity not recorded" rather than a bare dash — without claiming 0%.
   *
   * Deliberately the current answer, not a historical one: no setting
   * history is stored, so an entry whose agent simply never reported will
   * also read "not recorded" once the setting is off. An entry that *does*
   * carry a percentage keeps showing it either way, so activity measured
   * before the switch stays visible.
   */
  activityRecorded: boolean;
  /** Pairs with `type: 'resumed'`, which says *that* it happened where
   * this says how much. */
  idleSeconds: number | null;
  /** See `TimeEntry.reportedLateSeconds`: null when heard in good time. */
  reportedLateSeconds: number | null;
  /** Why Hi Day ended it, or null when the person did — see `STOP_REASONS`. */
  stopReason: StopReason | null;
  /** null while the entry is still running (endedAt is null). */
  durationSeconds: number | null;
  /** Whether the *viewer* can edit and split this entry — admin only. */
  canEdit: boolean;
  /** Whether the viewer can delete it — their own always, anyone's if an
   * admin. Wider than `canEdit` on purpose; see `canDeleteEntry`. */
  canDelete: boolean;
  /**
   * Every pause span on this entry, oldest first — the historical timesheet
   * view surfaces these (when a person paused and resumed) rather than only
   * the summed `pausedSeconds`. `TimeEntrySummary`'s live-timer paths
   * (start/stop/switch/current) don't carry this — only the list view needs
   * pause history, not just live pause state.
   */
  pauses: PauseSpan[];
  /**
   * Where the phone was when the timer was started and stopped (ADR-0042),
   * or null. Only on the timesheet list, so it reaches exactly the people
   * `listPage` lets see the entry: an admin, a manager of the person's
   * team, the person themself. Exports pick their own columns and leave
   * it out.
   */
  startLocation: LocationStamp | null;
  stopLocation: LocationStamp | null;
}

/**
 * Which entries a new span must not overlap. `tracked` means "nothing else
 * from this Device"; `manual` means "nothing else at all for this person".
 */
type OverlapScope = 'tracked' | 'manual';

/** Why a timer was ended for someone rather than by them. */
/**
 * How long after a limit stop the clients are still told about it. The
 * web and the agent poll independently, so the one that does the stopping
 * is not necessarily the one the person is looking at.
 */
const LIMIT_NOTICE_WINDOW_MS = 2 * 60 * 1000;

/** Organisation rows already read during one call; see `organisationRow`. */
type OrganisationMemo = Map<string, Organisation | null>;

export interface WorkTimeLimitReached {
  kind: 'daily' | 'weekly';
  limitHours: number;
}

export interface CurrentTimeEntry {
  /** The web's own entry, never a Device's — what its controls act on. */
  entry: TimeEntrySummary | null;
  /** A Device's running entry. Reported so the web can pin its own timer to
   * the same Project; never controlled from there. */
  elsewhere: TimeEntrySummary | null;
  /**
   * The server's own clock at the moment of the read — both the web
   * console and the desktop agent tick elapsed time from this instead of
   * their own local clocks, so a skewed device clock can't make the two
   * surfaces disagree about how long a timer has been running.
   */
  now: Date;
  /** Set on the one read that ends the timer, so the modal shows once. */
  limitReached?: WorkTimeLimitReached;
  /**
   * The person's worked seconds across every Device currently tracking,
   * counting shared wall-clock time once. Clients display this rather than
   * deriving elapsed time from `entry.startedAt`, so a second Device shows
   * the total already accrued instead of starting from zero (ADR-0022).
   */
  workedSeconds: number;
  /**
   * The web's own timer, cut at its last poll while its tab was quiet.
   * Reported so the page can say so, and under `flag` offered back so the
   * person can say whether they were working, but only when nothing of
   * theirs overlaps the time since. Web only.
   */
  cutWhileAway?: CutWhileAway | null;
}

export interface CutWhileAway {
  entryId: string;
  startedAt: Date;
  /** Where it was cut: its last poll. */
  endedAt: Date;
  projectId: string | null;
  taskId: string | null;
  /**
   * The server's clock as this answer was made. The page keeps the first
   * one it saw and sends it back with Discard, which starts again from
   * when the person came back, not from when they answered.
   */
  returnedAt: Date;
  /**
   * Whether Keep and Discard are offered: only under `flag`, as on the
   * desktop, and only on the day the timer was cut, in the Organisation's
   * zone, so one click can't count a night or a weekend as work. Otherwise
   * the page only says what happened.
   */
  canKeep: boolean;
}

/** The desktop's idle-hold answers (ADR-0028). */
export type CutWhileAwayAnswer = 'keep' | 'discard';

interface ValidatedStart {
  membership: Membership;
  task: Task | null;
}

interface PauseState {
  pausedAt: Date | null;
  pausedSeconds: number;
  spans: PauseSpan[];
}

const NO_PAUSE_STATE: PauseState = {
  pausedAt: null,
  pausedSeconds: 0,
  spans: [],
};

@Injectable()
export class TimeEntriesService {
  private readonly logger = new Logger(TimeEntriesService.name);

  constructor(
    @InjectRepository(TimeEntry)
    private readonly timeEntries: Repository<TimeEntry>,
    @InjectRepository(TimeEntryPause)
    private readonly timeEntryPauses: Repository<TimeEntryPause>,
    @InjectRepository(Membership)
    private readonly memberships: Repository<Membership>,
    @InjectRepository(Organisation)
    private readonly organisations: Repository<Organisation>,
    @InjectRepository(ProjectMembership)
    private readonly projectMemberships: Repository<ProjectMembership>,
    @InjectRepository(ProjectTeam)
    private readonly projectTeams: Repository<ProjectTeam>,
    @InjectRepository(Project)
    private readonly projects: Repository<Project>,
    @InjectRepository(Task)
    private readonly tasks: Repository<Task>,
    @InjectRepository(ActivitySample)
    private readonly activitySamples: Repository<ActivitySample>,
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly auditLogService: AuditLogService,
    private readonly captureCleanup: CaptureCleanupService,
  ) {}

  /**
   * Starts a new timer. Rejects with a 409 (carrying the entry already
   * running, if any) rather than silently stopping it — auto-stopping a
   * timer running on another device would mutate hours the person didn't
   * necessarily know were still ticking, which cuts against a trust-first
   * product. Use `switchTo` for the explicit "stop that one, start this
   * one" action.
   */

  /**
   * The open Time entry for one Device, not for the person.
   *
   * A Membership may have several timers running at once — one per Device —
   * so "the running timer" is only meaningful once a Device is named. The
   * web has no Device and passes null, which is its own scope: `deviceId IS
   * NULL` matches only web-started entries, never a desktop's.
   *
   * Superseded ADR-0006's one-timer-per-Membership rule; see
   * docs/adr/0022 for why parallel timers do not inflate reported hours.
   */
  private runningForDevice(
    membershipId: string,
    deviceId: string | null,
  ): FindOptionsWhere<TimeEntry> {
    return {
      membershipId,
      deviceId: deviceId === null ? IsNull() : deviceId,
      endedAt: IsNull(),
    };
  }

  /**
   * Every timer the person has running, across all their Devices.
   *
   * The web controls the account rather than a machine: its stop means "end
   * my tracking", which with parallel Devices is no longer a single entry.
   * Each is closed individually so per-Device history stays intact.
   */
  async stopAll(
    organisationId: string,
    userId: string,
    endedAt?: Date,
  ): Promise<TimeEntrySummary[]> {
    const membership = await this.getActiveMembership(organisationId, userId);
    const running = await this.timeEntries.find({
      where: { membershipId: membership.id, endedAt: IsNull() },
    });
    if (running.length === 0) {
      throw new NotFoundException('No timer is currently running.');
    }

    const resolvedEndedAt = endedAt ?? new Date();
    const stopped: TimeEntrySummary[] = [];
    for (const entry of running) {
      this.assertValidRange(entry.startedAt, resolvedEndedAt);
      entry.endedAt = resolvedEndedAt;
      const saved = await this.timeEntries.save(entry);
      await this.closeOpenPause(
        this.timeEntryPauses,
        saved.id,
        resolvedEndedAt,
      );
      stopped.push(await this.toSummary(saved));
    }

    await this.dataSource.transaction(async (manager) => {
      await this.auditLogService.record(manager, {
        action: 'time_entry.stopped_all',
        organisationId,
        actorUserId: userId,
        metadata: { timeEntryIds: running.map((entry) => entry.id) },
      });
    });

    return stopped;
  }

  /**
   * What the web shows: `entry` is the timer it started, so its controls
   * never reach into a machine the person is not looking at. A tracking
   * Device comes back as `elsewhere` instead.
   *
   * `workedSeconds` stays the union across every open entry, so a second
   * machine starting at 10:00 shows the hour the first already accrued.
   */
  async currentForAccount(
    organisationId: string,
    userId: string,
  ): Promise<CurrentTimeEntry> {
    const membership = await this.getActiveMembership(organisationId, userId);
    let running = await this.timeEntries.find({
      where: { membershipId: membership.id, endedAt: IsNull() },
      order: { startedAt: 'ASC' },
    });
    // A tab that comes back after the grace period is cut at its last poll,
    // as the hourly sweep would have cut it. Stamping it instead would count
    // a stretch nobody confirmed. Done before the limit check, so that
    // stretch can't trip a limit either.
    const quiet = running.find(
      (entry) =>
        entry.deviceId === null &&
        entry.lastSeenAt != null &&
        Date.now() - entry.lastSeenAt.getTime() > ABANDONED_TIMER_GRACE_MS,
    );
    if (quiet?.lastSeenAt) {
      await this.closeAbandonedEntry(quiet, quiet.lastSeenAt, 'browser');
      running = await this.timeEntries.find({
        where: { membershipId: membership.id, endedAt: IsNull() },
        order: { startedAt: 'ASC' },
      });
    }
    const limitReached = await this.stopIfOverWorkTimeLimit(
      membership,
      organisationId,
      running,
    );
    // Re-read after a stop, or the response would still show the timer
    // this very call just ended.
    const live = limitReached
      ? await this.timeEntries.find({
          where: { membershipId: membership.id, endedAt: IsNull() },
          order: { startedAt: 'ASC' },
        })
      : running;

    const own = live.find((entry) => entry.deviceId === null) ?? null;
    if (own) await this.recordWebHeartbeat(own);
    const onADevice = live.find((entry) => entry.deviceId !== null) ?? null;

    let cutWhileAway: CutWhileAway | null = null;
    if (!own) {
      const policy = await this.idlePolicyFor(organisationId);
      cutWhileAway = await this.cutWhileAwayFor(
        organisationId,
        membership.id,
        policy,
      );
      // ADR-0028: back before the idle timeout picks up as if it never
      // stopped, with no question. Re-read so the page sees it running.
      if (
        cutWhileAway &&
        (await this.restartWithinIdleThreshold(
          organisationId,
          userId,
          cutWhileAway,
          policy,
        ))
      ) {
        return await this.currentForAccount(organisationId, userId);
      }
    }

    return {
      entry: own ? await this.toSummary(own) : null,
      elsewhere: onADevice ? await this.toSummary(onADevice) : null,
      now: new Date(),
      workedSeconds: await this.unionWorkedSeconds(live),
      ...(limitReached ? { limitReached } : {}),
      cutWhileAway,
    };
  }

  /**
   * The Organisation's idle policy, which decides what a web timer cut
   * while its tab was quiet becomes, as it does for the desktop's idle hold.
   */
  private async idlePolicyFor(organisationId: string): Promise<IdlePolicy> {
    const organisation = await this.organisations.findOne({
      where: { id: organisationId },
    });
    const settings = (organisation?.settings ?? {}) as Partial<{
      idleHandling: IdlePolicy['handling'];
      idleThresholdMinutes: number;
      timezone: string;
    }>;
    return {
      handling: settings.idleHandling ?? DEFAULT_IDLE_POLICY.handling,
      thresholdMinutes:
        settings.idleThresholdMinutes ?? DEFAULT_IDLE_POLICY.thresholdMinutes,
      timezone: settings.timezone ?? DEFAULT_IDLE_POLICY.timezone,
    };
  }

  /**
   * Reopens the cut timer when the page came back within the idle
   * threshold, as if it never stopped. Only a threshold over the 30 min
   * grace can reach this, since nothing is cut sooner. A refused reopen (a
   * work limit, an archived Project, another tab that got there first)
   * leaves the question for the person instead.
   */
  private async restartWithinIdleThreshold(
    organisationId: string,
    userId: string,
    cut: CutWhileAway,
    policy: IdlePolicy,
  ): Promise<boolean> {
    const awayMs = cut.returnedAt.getTime() - cut.endedAt.getTime();
    if (!cut.canKeep || awayMs > policy.thresholdMinutes * 60_000) {
      return false;
    }
    try {
      await this.reopenCutEntry(organisationId, userId, cut);
      return true;
    } catch (error) {
      if (error instanceof HttpException) return false;
      throw error;
    }
  }

  /**
   * Keep: the cut entry carries on from where it was cut, running again as
   * if it never stopped, so the time away counts. It goes through the same
   * checks a start does. The time away was confirmed by the person, not
   * seen by Hi Day, so past the late-report floor it is tagged for an admin
   * the way a desktop's late-reported time is (`reportedLateSeconds`).
   */
  private async reopenCutEntry(
    organisationId: string,
    userId: string,
    cut: CutWhileAway,
  ): Promise<TimeEntrySummary> {
    const { membership } = await this.validateStart(
      organisationId,
      userId,
      cut.projectId,
      cut.taskId ?? undefined,
    );
    await this.assertAppAllowed(
      membership,
      organisationId,
      TimeEntrySource.WEB,
    );
    await this.assertWithinWorkTimeLimits(
      membership,
      organisationId,
      cut.endedAt,
    );
    const running = await this.timeEntries.find({
      where: { membershipId: membership.id, endedAt: IsNull() },
      relations: { device: true },
    });
    if (running.some((entry) => entry.deviceId === null)) {
      throw new ConflictException('A timer is already running on the web.');
    }
    await this.assertWebMatchesDevices(running, null, cut.projectId);

    const now = new Date();
    const keptSeconds = Math.round(
      (now.getTime() - cut.endedAt.getTime()) / 1000,
    );
    const late = await this.lateReportSeconds(
      organisationId,
      now.getTime() - cut.endedAt.getTime(),
    );

    let reopened: TimeEntry;
    try {
      reopened = await this.dataSource.transaction(async (manager) => {
        // Re-read inside the transaction: another tab may have answered.
        const fresh = await manager.findOne(TimeEntry, {
          where: { id: cut.entryId, organisationId },
        });
        if (
          !fresh?.endedAt ||
          !fresh.closedAsAbandoned ||
          fresh.endedAt.getTime() !== cut.endedAt.getTime()
        ) {
          throw new NotFoundException(
            'There is no stopped timer to answer for.',
          );
        }
        fresh.endedAt = null;
        fresh.closedAsAbandoned = false;
        fresh.lastSeenAt = now;
        if (late !== null) {
          fresh.reportedLateSeconds = Math.max(
            fresh.reportedLateSeconds ?? 0,
            late,
          );
        }
        const saved = await manager.save(fresh);
        await this.auditLogService.record(manager, {
          action: 'time_entry.kept_after_browser_offline',
          organisationId,
          actorUserId: userId,
          metadata: {
            timeEntryId: saved.id,
            cutAt: cut.endedAt.toISOString(),
            keptSeconds,
          },
        });
        return saved;
      });
    } catch (error) {
      // The web's one-timer index: another tab started one in between.
      if (isUniqueViolation(error)) {
        throw new ConflictException('A timer is already running on the web.');
      }
      throw error;
    }
    return await this.toSummary(reopened);
  }

  /**
   * The person's latest web timer the sweep cut, if they can still take it
   * back: nothing of theirs overlaps the time since the cut, whether it
   * started after it or was already running through it, so reopening it
   * can't count a stretch twice. Keep is only offered under `flag`: like
   * the desktop's idle hold, `auto_subtract` and `off` have nothing to ask,
   * so the page is only told what happened (ADR-0028).
   */
  private async cutWhileAwayFor(
    organisationId: string,
    membershipId: string,
    policy: IdlePolicy,
  ): Promise<CutWhileAway | null> {
    const cut = await this.timeEntries.findOne({
      where: {
        organisationId,
        membershipId,
        deviceId: IsNull(),
        closedAsAbandoned: true,
      },
      order: { endedAt: 'DESC' },
    });
    if (!cut?.endedAt) return null;

    // Anything still running, or that ended after the cut, covers part of
    // the time away: one that started after it, or one on another Device
    // that started before it and carried on.
    const overlapping = await this.timeEntries.findOne({
      where: [
        {
          organisationId,
          membershipId,
          id: Not(cut.id),
          endedAt: IsNull(),
        },
        {
          organisationId,
          membershipId,
          id: Not(cut.id),
          endedAt: MoreThan(cut.endedAt),
        },
      ],
    });
    if (overlapping) return null;

    const now = new Date();
    return {
      entryId: cut.id,
      startedAt: cut.startedAt,
      endedAt: cut.endedAt,
      projectId: cut.projectId,
      taskId: cut.taskId,
      returnedAt: now,
      canKeep:
        policy.handling === 'flag' &&
        dateKeyInZone(cut.endedAt, policy.timezone) ===
          dateKeyInZone(now, policy.timezone),
    };
  }

  /**
   * The person's answer to "your timer stopped while Hi Day wasn't open",
   * by the desktop's idle-hold rules (ADR-0028). Keep reopens the cut entry
   * so it carries on as if it never stopped, and tags the time away for an
   * admin. Discard leaves the entry ended at the cut and starts a new one
   * on the same Project and Task from now, so the time away is dropped. A
   * refused answer writes nothing, so the question
   * stays. Only the cut `/current` offers this person can be answered.
   */
  async answerCutWhileAway(
    organisationId: string,
    userId: string,
    timeEntryId: string,
    answer: CutWhileAwayAnswer,
  ): Promise<TimeEntrySummary> {
    const membership = await this.getActiveMembership(organisationId, userId);
    const offered = await this.cutWhileAwayFor(
      organisationId,
      membership.id,
      await this.idlePolicyFor(organisationId),
    );
    if (offered?.entryId !== timeEntryId) {
      throw new NotFoundException('There is no stopped timer to answer for.');
    }
    if (!offered.canKeep) {
      throw new BadRequestException(
        "That time can't be kept from here. Add it from your timesheet instead.",
      );
    }

    if (answer === 'keep') {
      return await this.reopenCutEntry(organisationId, userId, offered);
    }

    return await this.start(
      organisationId,
      userId,
      offered.projectId,
      offered.taskId ?? undefined,
      TimeEntrySource.WEB,
      null,
    );
  }

  /**
   * This poll is the web timer's heartbeat: a browser has no Device to
   * report for it, so being asked "what is running?" is the only sign the
   * page is still open. Throttled, and conditional on the entry still being
   * open so a poll racing a stop cannot touch a finished row.
   */
  private async recordWebHeartbeat(entry: TimeEntry): Promise<void> {
    const now = new Date();
    if (
      entry.lastSeenAt &&
      now.getTime() - entry.lastSeenAt.getTime() < WEB_HEARTBEAT_INTERVAL_MS
    ) {
      return;
    }
    await this.timeEntries.update(
      { id: entry.id, endedAt: IsNull() },
      { lastSeenAt: now },
    );
  }

  /** Union of the active time across these entries; see time-entry-union.util. */
  private async unionWorkedSeconds(
    entries: TimeEntry[],
    since?: Date,
  ): Promise<number> {
    if (entries.length === 0) return 0;
    return unionActiveSeconds(
      entries,
      await this.pausesByEntry(entries),
      new Date(),
      since,
    );
  }

  private async pausesByEntry(
    entries: TimeEntry[],
  ): Promise<Map<string, TimeEntryPause[]>> {
    const byEntry = new Map<string, TimeEntryPause[]>();
    if (entries.length === 0) return byEntry;
    const pauses = await this.timeEntryPauses.find({
      where: { timeEntryId: In(entries.map((entry) => entry.id)) },
    });
    for (const pause of pauses) {
      byEntry.set(pause.timeEntryId, [
        ...(byEntry.get(pause.timeEntryId) ?? []),
        pause,
      ]);
    }
    return byEntry;
  }

  /**
   * The day's baseline for a client that ticks the running time up itself:
   * what has been worked in the window *beyond* what the open entries cover.
   * The client adds the union of the open entries on top (`workedSeconds` of
   * the current timer), so baseline plus live equals the dashboard's union
   * over every entry, running ones included (ADR-0022). Time two entries
   * share counts once, so a finished web entry overlapping a running Device
   * is not added to the live clock a second time.
   *
   * Per Project the same subtraction is applied to the attributed figures,
   * which is exact in total and clamped so a rank change never goes negative.
   *
   * `deviceSeconds` is the same baseline for one Device's own entries alone,
   * for a clock that shows only what that machine tracked.
   */
  async completedWorkedTotals(
    organisationId: string,
    userId: string,
    from: Date,
    to: Date,
    deviceId: string | null = null,
  ): Promise<{
    workedSeconds: number;
    deviceSeconds: number;
    projects: { projectId: string; seconds: number }[];
  }> {
    const membership = await this.getActiveMembership(organisationId, userId);
    const entries = await this.timeEntries.find({
      where: {
        membershipId: membership.id,
        startedAt: Between(from, to),
      },
    });
    const open = entries.filter((entry) => entry.endedAt === null);
    const pauses = await this.pausesByEntry(entries);
    const now = new Date();

    const allByProject = attributeProjectSeconds(entries, pauses, now);
    const openByProject = attributeProjectSeconds(open, pauses, now);
    const ownEntries = entries.filter((entry) => entry.deviceId === deviceId);
    const ownOpen = ownEntries.filter((entry) => entry.endedAt === null);
    return {
      deviceSeconds:
        deviceId === null
          ? 0
          : Math.max(
              0,
              unionActiveSeconds(ownEntries, pauses, now) -
                unionActiveSeconds(ownOpen, pauses, now),
            ),
      workedSeconds: Math.max(
        0,
        unionActiveSeconds(entries, pauses, now) -
          unionActiveSeconds(open, pauses, now),
      ),
      projects: [...allByProject].map(([projectId, seconds]) => ({
        projectId,
        seconds: Math.max(0, seconds - (openByProject.get(projectId) ?? 0)),
      })),
    };
  }

  /**
   * Pauses or resumes every Device at once — the web's controls are
   * account-level, matching its stop.
   */
  async setPausedForAccount(
    organisationId: string,
    userId: string,
    paused: boolean,
  ): Promise<TimeEntrySummary[]> {
    const membership = await this.getActiveMembership(organisationId, userId);
    const running = await this.timeEntries.find({
      where: { membershipId: membership.id, endedAt: IsNull() },
    });
    if (running.length === 0) {
      throw new NotFoundException('No timer is currently running.');
    }

    const now = new Date();
    const summaries: TimeEntrySummary[] = [];
    for (const entry of running) {
      const open = await this.timeEntryPauses.findOne({
        where: { timeEntryId: entry.id, resumedAt: IsNull() },
      });
      if (paused && !open) {
        await this.timeEntryPauses.save(
          this.timeEntryPauses.create({
            organisationId,
            timeEntryId: entry.id,
            pausedAt: now,
            resumedAt: null,
          }),
        );
      } else if (!paused && open) {
        await this.closeOpenPause(this.timeEntryPauses, entry.id, now);
      }
      summaries.push(await this.toSummary(entry));
    }

    await this.dataSource.transaction(async (manager) => {
      await this.auditLogService.record(manager, {
        action: paused ? 'time_entry.paused_all' : 'time_entry.resumed_all',
        organisationId,
        actorUserId: userId,
        metadata: { timeEntryIds: running.map((entry) => entry.id) },
      });
    });

    return summaries;
  }

  async start(
    organisationId: string,
    userId: string,
    projectId: string | null,
    taskId: string | undefined,
    source: TimeEntrySource,
    deviceId: string | null,
    /** A device that was offline when start was pressed reports when that was. */
    requestedStartedAt?: Date,
    /**
     * `operationId` lets a replayed start be recognised — see
     * `TimeEntry.startOperationId`. `idleSeconds` is set only when the agent
     * is restarting after an idle prompt answered with Keep, and says how
     * much of this entry's opening the person was away for.
     */
    options: {
      operationId?: string;
      idleSeconds?: number;
      /** Where the phone was, already checked against the Organisation's
       * setting (`JobSitesService.stampFor`). Device routes only. */
      location?: LocationStamp | null;
    } = {},
  ): Promise<TimeEntrySummary> {
    // Before anything else, including the one-timer-per-device conflict
    // below: a replay of a start the server already accepted would
    // otherwise be refused with a 409 naming the very entry it created.
    const replayed = await this.entryForOperation(
      'startOperationId',
      options.operationId,
    );
    if (replayed) return await this.toSummary(replayed);

    const { membership, task } = await this.validateStart(
      organisationId,
      userId,
      projectId,
      taskId,
    );
    await this.assertAppAllowed(membership, organisationId, source);
    await this.assertWithinWorkTimeLimits(
      membership,
      organisationId,
      requestedStartedAt ?? new Date(),
    );

    // Another Device may be tracking anything, the same Project or a
    // different one. Only the Project totals made a different one a problem,
    // and attribution now settles those: a stretch tracked twice is credited
    // to one Project, so two of them cannot both claim it (ADR-0022).
    // Deliberately not auto-stopping the other device — ADR-0006's reasoning,
    // that silently ending a timer on a machine the person is not looking at
    // mutates hours feeding payroll, still holds.
    const elsewhere = await this.timeEntries.find({
      where: { membershipId: membership.id, endedAt: IsNull() },
      relations: { device: true },
    });

    // One timer per Device, and the web counts as one — matching the
    // index's NULLS NOT DISTINCT, so two browsers share a single web timer.
    const onThisSurface =
      deviceId === null
        ? elsewhere.find((entry) => entry.deviceId === null)
        : elsewhere.find((entry) => entry.deviceId === deviceId);
    if (onThisSurface) {
      throw new ConflictException({
        message:
          deviceId === null
            ? 'A timer is already running on the web.'
            : 'A timer is already running on this device.',
        runningEntry: await this.toSummary(onThisSurface),
      });
    }

    await this.assertWebMatchesDevices(elsewhere, deviceId, projectId);

    const startedAt = await this.resolveStartedAt(
      membership.id,
      deviceId,
      requestedStartedAt,
    );
    const idleSeconds = this.resolveKeptIdleSeconds(
      options.idleSeconds,
      requestedStartedAt,
      startedAt,
    );
    // Kept idle time is already shown as such, so it isn't counted as late:
    // the agent restarts from where input stopped once the person answers.
    const reportedLateSeconds =
      deviceId !== null && requestedStartedAt
        ? await this.lateReportSeconds(
            organisationId,
            Date.now() - startedAt.getTime() - (idleSeconds ?? 0) * 1000,
          )
        : null;
    const entry = this.timeEntries.create({
      organisationId,
      membershipId: membership.id,
      projectId,
      taskId: task?.id ?? null,
      startedAt,
      endedAt: null,
      source,
      deviceId,
      idleSeconds,
      // What `resumed` has always meant (see `TimeEntryType`) and until now
      // nothing ever set: an entry the person kept after an idle warning,
      // so it contains idle time on purpose.
      ...(idleSeconds !== null ? { type: TimeEntryType.RESUMED } : {}),
      startOperationId: options.operationId ?? null,
      stopOperationId: null,
      lastSeenAt: deviceId === null ? new Date() : null,
      reportedLateSeconds,
      ...locationColumns('start', options.location ?? null),
    });
    const saved = await this.saveOrReturnReplay(
      entry,
      'startOperationId',
      options.operationId,
    );

    await this.dataSource.transaction(async (manager) => {
      await this.auditLogService.record(manager, {
        action: 'time_entry.started',
        organisationId,
        actorUserId: userId,
        metadata: {
          timeEntryId: saved.id,
          projectId,
          taskId: task?.id ?? null,
          ...(requestedStartedAt
            ? {
                backdatedSeconds: Math.round(
                  (Date.now() - startedAt.getTime()) / 1000,
                ),
              }
            : {}),
          ...(idleSeconds !== null ? { keptIdleSeconds: idleSeconds } : {}),
        },
      });
    });

    return await this.toSummary(saved);
  }

  /**
   * Stops the caller's running timer. `endedAt`, when given, backdates the
   * stop instead of using "now" — the desktop agent's idle-discard flow
   * uses this to end the entry at when the person actually went idle,
   * rather than when the agent noticed and the person responded.
   */
  async stop(
    organisationId: string,
    userId: string,
    deviceId: string | null,
    endedAt?: Date,
    /** `pause` ends an entry too, and records itself as such. */
    options: {
      action?: 'time_entry.stopped' | 'time_entry.paused';
      /** `operationId` lets a replayed stop be recognised — see `TimeEntry.stopOperationId`. */
      operationId?: string;
      /** The entry the caller means — see `entryToCorrect`. */
      entryId?: string;
      /** As for `start`; lands on the segment the stop ends. */
      location?: LocationStamp | null;
      /** Why the Device ended it — see `cleanStopReason`. */
      stopReason?: unknown;
    } = {},
  ): Promise<TimeEntrySummary> {
    // Before the lookup below: a replay of a stop the server already
    // applied finds no running entry and would otherwise 404, which the
    // agent reads as "refused" and reports as lost time.
    const replayed = await this.entryForOperation(
      'stopOperationId',
      options.operationId,
    );
    if (replayed) return await this.toSummary(replayed);

    const membership = await this.getActiveMembership(organisationId, userId);
    const now = new Date();
    // A Device stamps a stop with its own clock, and one running ahead of
    // ours dates it in the future. Refusing that left the entry open — the
    // agent drops a refused stop, and capture carried on after the person
    // had stopped — so it ends now instead, as a future start already
    // starts now (`resolveStartedAt`). The web's clock is never consulted.
    const aheadOfServerMs =
      deviceId !== null && endedAt ? endedAt.getTime() - now.getTime() : 0;
    let resolvedEndedAt = aheadOfServerMs > 0 ? now : (endedAt ?? now);
    // Survives the server having rewritten its own guess in the meantime;
    // "whatever is running now" does not.
    const named = options.entryId
      ? await this.entryToCorrect(
          organisationId,
          membership.id,
          deviceId,
          options.entryId,
        )
      : null;
    if (named?.settled) return await this.toSummary(named.entry);

    let running =
      named?.entry ??
      (await this.timeEntries.findOne({
        where: this.runningForDevice(membership.id, deviceId),
      })) ??
      (await this.abandonedEntryToExtend(
        membership.id,
        deviceId,
        resolvedEndedAt,
      ));
    if (!running) {
      throw new NotFoundException(
        'No timer is currently running on this device.',
      );
    }

    const chain = await this.provisionalChain(
      membership.id,
      deviceId,
      running,
      resolvedEndedAt,
    );
    // A Device's stop can also be dated at or before the entry's start: an
    // idle stop is dated where input stopped, which for a timer the agent
    // started by itself is before it began, and a start `resolveStartedAt`
    // moved forward can pass a stop already queued. Refusing it reported
    // the time as "could not be saved", so it ends where the entry began.
    // Only for the entry the stop names: one that names none may be a stale
    // stop from an agent that lost the start it belonged to, and would end
    // whatever is running now — a timer that really is in use.
    const beforeStartMs =
      deviceId !== null && named && aheadOfServerMs <= 0
        ? chain.target.startedAt.getTime() - resolvedEndedAt.getTime()
        : -1;
    if (aheadOfServerMs > 0 || beforeStartMs >= 0) {
      // Never refused, for the reasons above. An entry whose start was
      // itself pulled back to now can begin this very millisecond.
      if (resolvedEndedAt.getTime() <= chain.target.startedAt.getTime()) {
        resolvedEndedAt = new Date(chain.target.startedAt.getTime() + 1);
      }
    } else {
      this.assertValidRange(chain.target.startedAt, resolvedEndedAt);
    }
    await this.dropInvented(chain.invented, resolvedEndedAt);
    running = chain.target;

    // The sweeper ended it at the last moment the server heard from the
    // Device. Whatever this stop adds past that, the server is only now
    // hearing about.
    if (
      running.closedAsAbandoned &&
      running.endedAt &&
      resolvedEndedAt.getTime() > running.endedAt.getTime()
    ) {
      const late = await this.lateReportSeconds(
        organisationId,
        now.getTime() - running.endedAt.getTime(),
      );
      if (late !== null) {
        running.reportedLateSeconds = Math.max(
          running.reportedLateSeconds ?? 0,
          late,
        );
      }
    }

    running.endedAt = resolvedEndedAt;
    running.stopOperationId = options.operationId ?? null;
    running.stopReason = cleanStopReason(options.stopReason);
    if (options.location) {
      Object.assign(running, locationColumns('stop', options.location));
    }
    // Whether or not it was: this is now a stop somebody made, so it must
    // never be extended a second time.
    running.closedAsAbandoned = false;
    const saved = await this.saveOrReturnReplay(
      running,
      'stopOperationId',
      options.operationId,
    );
    // Never leave a dangling open pause span on a stopped entry — close it
    // at the same instant the entry itself ends, rather than requiring the
    // caller to resume first.
    await this.closeOpenPause(this.timeEntryPauses, saved.id, resolvedEndedAt);

    await this.dataSource.transaction(async (manager) => {
      await this.auditLogService.record(manager, {
        action: options.action ?? 'time_entry.stopped',
        organisationId,
        actorUserId: userId,
        metadata: {
          timeEntryId: saved.id,
          // How far before the request the entry ended. Said as a fact
          // rather than as "idle time discarded": the desktop also ends an
          // entry where input stopped while it waits to hear whether that
          // time is kept, and replays stops it queued offline — neither
          // discards anything. Whether idle time was kept shows on the
          // next start's own `backdatedSeconds` (ADR-0028).
          ...(endedAt && aheadOfServerMs <= 0
            ? {
                backdatedSeconds: Math.round(
                  (Date.now() - resolvedEndedAt.getTime()) / 1000,
                ),
              }
            : {}),
          // How far ahead the Device's clock dated the stop it sent.
          ...(aheadOfServerMs > 0
            ? { clockAheadSeconds: Math.round(aheadOfServerMs / 1000) }
            : {}),
          // How far before the entry's start the Device dated the stop.
          ...(beforeStartMs >= 0
            ? { beforeStartSeconds: Math.round(beforeStartMs / 1000) }
            : {}),
        },
      });
    });

    return await this.toSummary(saved);
  }

  /**
   * The web may track alongside a Device, but only the same Project:
   * "laptop says X, browser says Y" is a split the person cannot see,
   * unlike two machines they picked up one at a time. Devices keep their
   * freedom to differ from each other (ADR-0022).
   */
  private async assertWebMatchesDevices(
    running: TimeEntry[],
    deviceId: string | null,
    projectId: string | null,
  ): Promise<void> {
    if (deviceId !== null) return;
    const onDevices = running.filter((entry) => entry.deviceId !== null);
    if (
      onDevices.length === 0 ||
      onDevices.some((entry) => entry.projectId === projectId)
    ) {
      return;
    }
    throw new ConflictException({
      message:
        'Your device is tracking a different project. Start that same project here, or stop it there first.',
      runningEntry: await this.toSummary(onDevices[0]),
    });
  }

  /**
   * Atomically stops whatever's currently running (if anything) and starts
   * a new timer, in one transaction — the explicit alternative to the 409
   * `start` throws, so there's no client-side gap between the stop and the
   * next start.
   *
   * It starts a timer either way, so it answers to Allowed apps just as
   * `start` does — a running timer the setting disallows was already ended
   * when the setting changed (`stopEntriesDisallowedByApps`).
   *
   * It answers to the work-time limits and tracking-disabled days as `start`
   * does too, whenever it starts tracking that wasn't already happening: a
   * different Project or Task, nothing running on this Device, or a paused
   * entry (a switch on one resumes it). Without that, switching was a way
   * round both — and a disabled day is only ever enforced at the start, so
   * that bypass was permanent. The one switch left unchecked is a
   * *continuation*: the same Project and Task this Device is already
   * tracking, which is how the agent splits its running entry at midnight
   * and when a capture setting changes. That adds no tracking, the polls
   * still stop it at a limit, and refusing it would only leave the entry
   * unsplit while the agent retried on every poll.
   */
  async switchTo(
    organisationId: string,
    userId: string,
    projectId: string | null,
    taskId: string | undefined,
    source: TimeEntrySource,
    deviceId: string | null,
    /**
     * One id per row this writes — see `SwitchTimeEntryDto`. A switch whose
     * response was lost replays as the queued stop/start pair the agent
     * records offline, and those carry the same two ids, so each half finds
     * the row the switch already wrote instead of colliding with it.
     */
    options: { stopOperationId?: string; startOperationId?: string } = {},
  ): Promise<TimeEntrySummary> {
    // Before anything else, exactly as `start` and `stop` do: a switch that
    // already happened must answer with what it wrote, not start a second
    // entry beside it.
    const replayed = await this.entryForOperation(
      'startOperationId',
      options.startOperationId,
    );
    if (replayed) return await this.toSummary(replayed);

    const { membership, task } = await this.validateStart(
      organisationId,
      userId,
      projectId,
      taskId,
    );
    const running = await this.timeEntries.find({
      where: { membershipId: membership.id, endedAt: IsNull() },
    });
    await this.assertAppAllowed(membership, organisationId, source);
    if (!(await this.continuesThisDevice(running, deviceId, projectId, task))) {
      await this.assertWithinWorkTimeLimits(
        membership,
        organisationId,
        new Date(),
      );
    }
    await this.assertWebMatchesDevices(running, deviceId, projectId);

    const saved = await this.dataSource.transaction(async (manager) => {
      // Scoped to this Device: switching on one machine stops that machine's
      // timer, never another's. Leaving two Devices on different Projects is
      // a supported state — attribution credits any shared stretch to one of
      // them (ADR-0022) — so nothing here needs to guard against it.
      const running = await manager.findOne(TimeEntry, {
        where: this.runningForDevice(membership.id, deviceId),
      });

      if (running) {
        const stoppedAt = new Date();
        running.endedAt = stoppedAt;
        running.stopOperationId = options.stopOperationId ?? null;
        await manager.save(running);
        await this.closeOpenPause(
          manager.getRepository(TimeEntryPause),
          running.id,
          stoppedAt,
        );
        await this.auditLogService.record(manager, {
          action: 'time_entry.stopped',
          organisationId,
          actorUserId: userId,
          metadata: { timeEntryId: running.id },
        });
      }

      const entry = manager.create(TimeEntry, {
        organisationId,
        membershipId: membership.id,
        projectId,
        taskId: task?.id ?? null,
        startedAt: new Date(),
        endedAt: null,
        source,
        deviceId,
        lastSeenAt: deviceId === null ? new Date() : null,
        startOperationId: options.startOperationId ?? null,
      });
      const savedEntry = await manager.save(entry);

      await this.auditLogService.record(manager, {
        action: 'time_entry.started',
        organisationId,
        actorUserId: userId,
        metadata: {
          timeEntryId: savedEntry.id,
          projectId,
          taskId: task?.id ?? null,
          switchedFromTimeEntryId: running?.id ?? null,
        },
      });

      return savedEntry;
    });

    return await this.toSummary(saved);
  }

  /**
   * Whether a switch only continues what this Device is already tracking —
   * same Project, same Task, not paused — so it splits the entry rather than
   * starting any tracking. Matched exactly as `runningForDevice` matches it,
   * the web counting as one Device: the same Project running somewhere else
   * is new tracking here.
   */
  private async continuesThisDevice(
    running: TimeEntry[],
    deviceId: string | null,
    projectId: string | null,
    task: Task | null | undefined,
  ): Promise<boolean> {
    const onThisDevice = running.find((entry) =>
      deviceId === null ? entry.deviceId === null : entry.deviceId === deviceId,
    );
    if (
      !onThisDevice ||
      onThisDevice.projectId !== projectId ||
      onThisDevice.taskId !== (task?.id ?? null)
    ) {
      return false;
    }
    const openPause = await this.timeEntryPauses.findOne({
      where: { timeEntryId: onThisDevice.id, resumedAt: IsNull() },
    });
    return openPause === null;
  }

  async current(
    organisationId: string,
    userId: string,
    deviceId: string | null,
  ): Promise<CurrentTimeEntry> {
    const membership = await this.getActiveMembership(organisationId, userId);
    const [running, allRunning] = await Promise.all([
      this.timeEntries.findOne({
        where: this.runningForDevice(membership.id, deviceId),
      }),
      this.timeEntries.find({
        where: { membershipId: membership.id, endedAt: IsNull() },
      }),
    ]);

    // The agent polls this as the web polls `currentForAccount`, so a
    // limit has to bite here too. One Organisation read between the two, on
    // an endpoint every Device hits every fifteen seconds.
    const organisations: OrganisationMemo = new Map();
    const limitReached = await this.stopIfOverWorkTimeLimit(
      membership,
      organisationId,
      allRunning,
      organisations,
    );
    const live = limitReached
      ? await this.timeEntries.find({
          where: { membershipId: membership.id, endedAt: IsNull() },
        })
      : allRunning;
    const stillRunning = limitReached
      ? (live.find((entry) => entry.id === running?.id) ?? null)
      : running;
    const other = live.find((entry) => entry.id !== stillRunning?.id) ?? null;

    return {
      entry: stillRunning ? await this.toSummary(stillRunning) : null,
      // Where else the person is tracking. Reported, never controlled:
      // this Device's stop ends this Device's timer only.
      elsewhere: other ? await this.toSummary(other) : null,
      now: new Date(),
      // Account-wide on purpose: this Device displays the person's total, so
      // a machine joining at 10:00 shows the hour another already accrued.
      // Today's share only, matching the agent's own `workedSoFarMs`.
      workedSeconds: await this.unionWorkedSeconds(
        live,
        this.startOfDayInZone(
          new Date(),
          await this.organisationTimezone(organisationId, organisations),
        ),
      ),
      ...(limitReached ? { limitReached } : {}),
    };
  }

  /**
   * A timesheet: the caller's entries, or another member's for an admin
   * (anyone) or a manager (people on teams they manage — see
   * canSeeMembership), most recent first with
   * Project/Task names resolved.
   *
   * `from`/`to` filter `startedAt` inclusively. The frontend resolves what
   * "today" means in the viewer's timezone, so this stays timezone-naive.
   */
  async list(
    organisationId: string,
    userId: string,
    targetMembershipId?: string,
    from?: Date,
    to?: Date,
  ): Promise<TimeEntryListItem[]> {
    const page = await this.listPage(
      organisationId,
      userId,
      targetMembershipId,
      from,
      to,
    );
    return page.entries;
  }

  /**
   * Every entry whose `startedAt` falls in `[from, to]`, following
   * `listPage` until the range is exhausted, for reports and anything else
   * whose totals must be complete. A single `list()` call stops at
   * LIST_LIMIT, and desktop users easily pass that in a month (pauses,
   * idle holds and midnight splits each make a new entry), so a report
   * built from one call silently loses its earliest days.
   */
  async listAllInRange(
    organisationId: string,
    userId: string,
    targetMembershipId: string | undefined,
    from: Date,
    to: Date,
  ): Promise<TimeEntryListItem[]> {
    const entries: TimeEntryListItem[] = [];
    let cursor: TimeEntryCursor | undefined;
    do {
      const page = await this.listPage(
        organisationId,
        userId,
        targetMembershipId,
        from,
        to,
        cursor,
      );
      entries.push(...page.entries);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    return entries;
  }

  /**
   * One page of `list()`, newest first, starting strictly after `cursor`
   * when one is given. `nextCursor` is set only when older entries remain.
   */
  async listPage(
    organisationId: string,
    userId: string,
    targetMembershipId?: string,
    from?: Date,
    to?: Date,
    cursor?: TimeEntryCursor,
  ): Promise<TimeEntryListPage> {
    const membership = await this.getActiveMembership(organisationId, userId);

    let subjectMembershipId = membership.id;
    if (targetMembershipId && targetMembershipId !== membership.id) {
      // Role first, existence second: a member who can never read anyone
      // else's timesheet shouldn't learn from a 404-vs-403 whether a given
      // membership id exists.
      if (!canSeeAnyone(membership)) {
        throw new ForbiddenException(
          "Only an admin or manager can view another member's timesheet.",
        );
      }
      const target = await this.memberships.findOne({
        where: { id: targetMembershipId, organisationId },
      });
      if (!target) {
        throw new NotFoundException('Member not found.');
      }
      if (
        !(await this.canSeeMembership(membership, organisationId, target.id))
      ) {
        throw new ForbiddenException(
          'You can only view the timesheets of members on teams you manage.',
        );
      }
      subjectMembershipId = target.id;
    }

    const range =
      from && to
        ? Between(from, to)
        : from
          ? MoreThanOrEqual(from)
          : to
            ? LessThanOrEqual(to)
            : undefined;
    const base = { membershipId: subjectMembershipId };
    // Keyset paging: strictly older than the cursor, or as old with a
    // smaller id — matching the `startedAt DESC, id DESC` order below.
    const where: FindOptionsWhere<TimeEntry> | FindOptionsWhere<TimeEntry>[] =
      cursor
        ? [
            {
              ...base,
              startedAt: range
                ? And(range, LessThan(cursor.startedAt))
                : LessThan(cursor.startedAt),
            },
            {
              ...base,
              startedAt: Equal(cursor.startedAt),
              id: LessThan(cursor.id),
            },
          ]
        : { ...base, ...(range ? { startedAt: range } : {}) };

    // One extra row tells us whether another page exists, without a
    // trailing empty request.
    const rows = await this.timeEntries.find({
      where,
      // `membership.user` is loaded only for the member's display name, so
      // confirmations can say whose hours they are about to touch.
      relations: { project: true, task: true, membership: { user: true } },
      order: { startedAt: 'DESC', id: 'DESC' },
      take: LIST_LIMIT + 1,
    });
    const hasMore = rows.length > LIST_LIMIT;
    const entries = hasMore ? rows.slice(0, LIST_LIMIT) : rows;
    const oldest = entries[entries.length - 1];

    const pauseStates = await this.getPauseStatesFor(
      entries.map((entry) => entry.id),
    );
    const activity = await this.getActivityFor(subjectMembershipId, entries);
    const canModifyTime = await this.canModifyTime(membership, organisationId);
    const activityRecorded = await this.isActivityRecordedFor(
      organisationId,
      subjectMembershipId,
    );
    return {
      entries: entries.map((entry) =>
        this.toListItem(
          entry,
          membership,
          pauseStates.get(entry.id) ?? NO_PAUSE_STATE,
          canModifyTime,
          activity.get(entry.id),
          activityRecorded,
        ),
      ),
      nextCursor:
        hasMore && oldest
          ? { startedAt: oldest.startedAt, id: oldest.id }
          : null,
    };
  }

  /**
   * Every entry for one membership whose `[startedAt, endedAt)` interval
   * overlaps `[start, end)` — an attribution lookup (which project was
   * being timed at some instant), not a display listing. No pagination, no
   * relations, no pause-state resolution, unlike `list()`. Callers fetch
   * once per request and match many instants against the result in memory
   * via `findEntryCovering` (see `common/time-entry-coverage.util.ts`) —
   * never a query per instant.
   */
  async listCoveringWindow(
    organisationId: string,
    membershipId: string,
    start: Date,
    end: Date,
  ): Promise<TimeEntryCoverageWindow[]> {
    return this.timeEntries
      .createQueryBuilder('entry')
      .select([
        'entry.id',
        'entry.projectId',
        'entry.startedAt',
        'entry.endedAt',
      ])
      .where('entry.organisationId = :organisationId', { organisationId })
      .andWhere('entry.membershipId = :membershipId', { membershipId })
      .andWhere('entry.startedAt < :end', { end })
      .andWhere('(entry.endedAt IS NULL OR entry.endedAt > :start)', { start })
      .getMany();
  }

  /**
   * What the Screenshots 10-minute view needs: tracked time overlapping the
   * window, pauses netted out and tagged with its Project, plus the samples
   * touching it. Here rather than in `ScreenshotsService` so a slot's
   * seconds come from the same union rule the timesheet's own total uses
   * (docs/adr/0022) — a second implementation would be a second opinion
   * about somebody's hours.
   */
  async trackedDay(
    organisationId: string,
    membershipId: string,
    from: Date,
    to: Date,
  ): Promise<{
    intervals: SlotProjectInterval[];
    samples: SlotSamplePeriod[];
  }> {
    const [entries, samples] = await Promise.all([
      this.timeEntries
        .createQueryBuilder('entry')
        .where('entry.organisationId = :organisationId', { organisationId })
        .andWhere('entry.membershipId = :membershipId', { membershipId })
        .andWhere('entry.startedAt < :to', { to })
        .andWhere('(entry.endedAt IS NULL OR entry.endedAt > :from)', { from })
        .getMany(),
      this.activitySamples.find({
        where: {
          membershipId,
          periodStart: LessThan(to),
          periodEnd: MoreThan(from),
        },
      }),
    ]);

    const pauses = await this.pausesByEntry(entries);
    const now = new Date();
    const intervals = entries.flatMap((entry) =>
      activeIntervals(entry, pauses.get(entry.id) ?? [], now).map(
        (interval) => ({ ...interval, projectId: entry.projectId ?? null }),
      ),
    );

    return {
      intervals,
      samples: samples.map((sample) => ({
        periodStart: sample.periodStart,
        periodEnd: sample.periodEnd,
        activePercentage: sample.activePercentage,
        inputCounts: inputCountsOf(sample),
      })),
    };
  }

  /**
   * What the Insights Timeline needs: every entry overlapping the window
   * with its kind and pauses intact, plus the samples touching it. Unlike
   * `trackedDay`, the entries keep their `type` and `idleSeconds`, because
   * the Timeline colours tracked, manual and idle time apart. Here for the
   * same reason as `trackedDay` — one place reads somebody's hours.
   */
  async timelineWindow(
    organisationId: string,
    membershipId: string,
    from: Date,
    to: Date,
  ): Promise<TimelineWindow> {
    const windows = await this.timelineWindows(
      organisationId,
      [membershipId],
      from,
      to,
    );
    return windows.get(membershipId)!;
  }

  /**
   * `timelineWindow` for several members in two queries rather than two
   * per member — what Insights Performance needs for its organisation and
   * team averages. Every requested member gets an entry, empty or not.
   */
  async timelineWindows(
    organisationId: string,
    membershipIds: string[],
    from: Date,
    to: Date,
  ): Promise<Map<string, TimelineWindow>> {
    const windows = new Map<string, TimelineWindow>(
      membershipIds.map((id) => [
        id,
        { entries: [], pausesByEntry: new Map(), samples: [] },
      ]),
    );
    if (membershipIds.length === 0) return windows;

    const [entries, samples] = await Promise.all([
      this.timeEntries
        .createQueryBuilder('entry')
        .where('entry.organisationId = :organisationId', { organisationId })
        .andWhere('entry.membershipId IN (:...membershipIds)', {
          membershipIds,
        })
        .andWhere('entry.startedAt < :to', { to })
        .andWhere('(entry.endedAt IS NULL OR entry.endedAt > :from)', { from })
        .getMany(),
      this.activitySamples.find({
        where: {
          organisationId,
          membershipId: In(membershipIds),
          periodStart: LessThan(to),
          periodEnd: MoreThan(from),
        },
      }),
    ]);

    const pausesByEntry = await this.pausesByEntry(entries);
    for (const entry of entries) {
      const window = windows.get(entry.membershipId)!;
      window.entries.push(entry);
      const pauses = pausesByEntry.get(entry.id);
      if (pauses) window.pausesByEntry.set(entry.id, pauses);
    }
    for (const sample of samples) {
      windows.get(sample.membershipId)!.samples.push({
        periodStart: sample.periodStart,
        periodEnd: sample.periodEnd,
        activePercentage: sample.activePercentage,
        inputCounts: inputCountsOf(sample),
      });
    }
    return windows;
  }

  /**
   * Keeps a running timer from silently spanning multiple calendar days —
   * without this, a timer left running overnight attributes its entire
   * elapsed time to whichever day it started, corrupting every per-day
   * aggregate (dashboard, timesheet). Runs hourly, same cadence as
   * `ScreenshotsService.deleteExpired`.
   *
   * Splits at the *Organisation's* midnight, not the server's. It used to
   * use the server's, and production runs UTC, so a team in EAT had its
   * days cut at 3am — every overnight timer produced an entry starting
   * 3:00 AM that nobody worked.
   */
  // waitForCompletion: never overlaps its last run, and lets a shutdown wait
  // for it (see CronShutdownService).
  @Cron(CronExpression.EVERY_HOUR, {
    name: 'day-boundary-split',
    waitForCompletion: true,
  })
  async splitRunningEntriesAcrossDayBoundary(): Promise<void> {
    // Before the split, never after: an entry whose Device has gone should
    // be closed where the Device was last heard from, and splitting it
    // first would leave the half after midnight starting later than that
    // instant and so impossible to close honestly.
    await this.closeEntriesFromDevicesThatWentAway();
    await this.closeWebEntriesThatWentAway();

    const now = new Date();
    // One pass per timezone, each against that zone's own midnight. A single
    // cut-off for everyone can't work: UTC's midnight came 8 hours before
    // Los Angeles's, so an entry started there at 21:00 wasn't picked up
    // until the *next* UTC midnight — split 16 hours late, with the daily
    // limit and every per-day total wrong until then. There are only ever a
    // handful of zones, and each query selects only entries that really
    // cross their organisation's midnight, oldest first, so a batch is never
    // spent on entries that aren't due.
    for (const configured of await this.timezonesInUse()) {
      // A zone Intl can't read would throw and stop every other zone's
      // split; UTC is what such an Organisation's days were cut at anyway.
      const zone = isValidTimezone(configured) ? configured : 'UTC';
      const todayStart = this.startOfDayInZone(now, zone);
      const running = await this.timeEntries.find({
        where: {
          endedAt: IsNull(),
          startedAt: LessThan(todayStart),
          organisationId: Raw(
            (column) =>
              `${column} IN (SELECT "id" FROM "organisations" WHERE COALESCE("settings"->>'timezone', 'UTC') = :zone)`,
            { zone: configured },
          ),
        },
        order: { startedAt: 'ASC' },
        take: DAY_BOUNDARY_SPLIT_BATCH_SIZE,
      });

      for (const entry of running) {
        await this.splitAcrossDayBoundaries(entry.id, todayStart, zone);
      }
    }
  }

  /** Every timezone an Organisation is set to, as stored — UTC for none. */
  private async timezonesInUse(): Promise<string[]> {
    const rows = await this.organisations
      .createQueryBuilder('organisation')
      .select(
        "DISTINCT COALESCE(organisation.settings->>'timezone', 'UTC')",
        'zone',
      )
      .getRawMany<{ zone: string }>();
    return rows.map((row) => row.zone);
  }

  /**
   * Ends a timer at the last time its Device was heard from.
   *
   * Shutdown requests are best-effort, so a timer may remain open
   * if the machine stops before the request completes. Day-boundary
   * splits keep carrying it forward, potentially billing unworked time.
   *
   * Since the agent heartbeats every 60 seconds, `lastSeenAt` marks
   * the last known active time.
   *
   * Only applies to desktop Devices; see `closeWebEntriesThatWentAway` for
   * browsers. Phones are left out: iOS and Android suspend an app soon after
   * it leaves the screen, so a phone goes quiet while its person is still
   * working, and silence says nothing about whether they stopped. A phone's
   * timer runs until it is stopped, and the app reminds them it is running.
   */
  async closeEntriesFromDevicesThatWentAway(now = new Date()): Promise<void> {
    const goneSince = new Date(now.getTime() - ABANDONED_TIMER_GRACE_MS);

    const abandoned = await this.timeEntries
      .createQueryBuilder('entry')
      .innerJoin(Device, 'device', 'device.id = entry.deviceId')
      .where('entry.endedAt IS NULL')
      .andWhere('entry.deviceId IS NOT NULL')
      .andWhere('device.lastSeenAt IS NOT NULL')
      .andWhere('device.lastSeenAt < :goneSince', { goneSince })
      .andWhere('device.platform NOT IN (:...mobilePlatforms)', {
        mobilePlatforms: MOBILE_DEVICE_PLATFORMS,
      })
      .select(['entry.id', 'entry.startedAt'])
      .addSelect('device.lastSeenAt', 'device_lastSeenAt')
      .take(ABANDONED_ENTRY_BATCH_SIZE)
      .getRawAndEntities();

    for (const [index, entry] of abandoned.entities.entries()) {
      const lastSeenAt = new Date(
        (abandoned.raw[index] as { device_lastSeenAt: string | Date })
          .device_lastSeenAt,
      );

      await this.closeAbandonedEntry(entry, lastSeenAt, 'device');
    }
  }

  /**
   * Ends a web timer at the last time its browser polled.
   *
   * A browser can be closed, or its machine switched off, without ever
   * sending the stop; the entry would then run until somebody noticed.
   * `currentForAccount` stamps `lastSeenAt` while the page is open, so a
   * stamp older than the grace period means nobody is there.
   *
   * An entry without a stamp is left alone: the migration stamps the ones
   * already running, and every new one is stamped at start.
   */
  async closeWebEntriesThatWentAway(now = new Date()): Promise<void> {
    const goneSince = new Date(now.getTime() - ABANDONED_TIMER_GRACE_MS);

    const abandoned = await this.timeEntries.find({
      where: {
        endedAt: IsNull(),
        deviceId: IsNull(),
        lastSeenAt: LessThan(goneSince),
      },
      take: ABANDONED_ENTRY_BATCH_SIZE,
    });

    for (const entry of abandoned) {
      if (!entry.lastSeenAt) continue;
      await this.closeAbandonedEntry(entry, entry.lastSeenAt, 'browser');
    }
  }

  /**
   * Closes `entry` at `lastSeenAt`, the last instant its client was alive —
   * or deletes it when it began after that, which a day-boundary split
   * produces by carrying an abandoned timer past midnight. Such an entry
   * holds no worked time, so it is removed rather than kept as an empty
   * record.
   */
  private async closeAbandonedEntry(
    entry: TimeEntry,
    lastSeenAt: Date,
    origin: 'device' | 'browser',
  ): Promise<void> {
    if (lastSeenAt.getTime() <= entry.startedAt.getTime()) {
      await this.removeEntryHoldingNoWork(entry, lastSeenAt, origin);
      return;
    }

    await this.dataSource.transaction(async (manager) => {
      // Re-read inside the transaction: the client may have come back and
      // stopped it between the query and here.
      const fresh = await manager.findOne(TimeEntry, {
        where: { id: entry.id },
      });
      if (!fresh || fresh.endedAt !== null) return;

      fresh.endedAt = lastSeenAt;
      // So a Device that was merely offline can correct this later — see
      // `abandonedEntryToExtend`.
      fresh.closedAsAbandoned = true;
      await manager.save(fresh);
      await this.closeOpenPause(
        manager.getRepository(TimeEntryPause),
        fresh.id,
        lastSeenAt,
      );

      await this.auditLogService.record(manager, {
        action: `time_entry.closed_${origin}_offline`,
        organisationId: fresh.organisationId,
        metadata: {
          timeEntryId: fresh.id,
          deviceId: fresh.deviceId,
          endedAt: lastSeenAt.toISOString(),
        },
      });
    });

    this.logger.log(
      `[abandoned] entry=${entry.id} ended at ${lastSeenAt.toISOString()} — ` +
        `its ${origin} had not reported since then`,
    );
  }

  /**
   * Deletes an entry created by splitting a timer past its client's
   * lifetime. No worked time exists to preserve; associated pauses are
   * deleted via the foreign key, and no captures can reference an entry
   * outside the client's runtime.
   */
  private async removeEntryHoldingNoWork(
    entry: TimeEntry,
    lastSeenAt: Date,
    origin: 'device' | 'browser',
  ): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      const fresh = await manager.findOne(TimeEntry, {
        where: { id: entry.id },
      });
      if (!fresh || fresh.endedAt !== null) return;

      await this.auditLogService.record(manager, {
        action: `time_entry.removed_${origin}_offline`,
        organisationId: fresh.organisationId,
        metadata: {
          timeEntryId: fresh.id,
          deviceId: fresh.deviceId,
          startedAt: fresh.startedAt.toISOString(),
          ...(origin === 'device'
            ? { deviceLastSeenAt: lastSeenAt.toISOString() }
            : { lastSeenAt: lastSeenAt.toISOString() }),
        },
      });
      await manager.delete(TimeEntry, { id: fresh.id });
    });

    this.logger.log(
      `[abandoned] entry=${entry.id} removed — it began ${entry.startedAt.toISOString()}, ` +
        `after its ${origin} was last seen ${lastSeenAt.toISOString()}, so it holds no worked time`,
    );
  }

  /**
   * Refuses a timer on a day tracking is off, or past a ceiling. Expected
   * hours are deliberately not consulted — a target, never a cap. Days and
   * the weekly reset follow the Organisation's timezone and week start, so
   * a limit means the same thing to everyone in it.
   */
  private async assertWithinWorkTimeLimits(
    membership: Membership,
    organisationId: string,
    now: Date,
  ): Promise<void> {
    const organisations: OrganisationMemo = new Map();
    const limits = await this.workTimeLimitsFor(
      organisationId,
      membership,
      organisations,
    );
    const zone = await this.organisationTimezone(organisationId, organisations);

    // Read in the Organisation's zone, not the server's: near midnight the
    // two disagree, and a disabled day has to mean the member's day.
    const weekday = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      weekday: 'short',
    }).format(now) as (typeof DAY_LABELS)[number];
    const day = DAY_LABELS.indexOf(weekday);

    if (limits.trackingDisabledDays.includes(day)) {
      throw new ForbiddenException(
        `Your organisation has time tracking switched off on ${DAY_LABELS[day]}.`,
      );
    }

    if (limits.dailyLimitHours !== null) {
      const workedToday = await this.workedSecondsSince(
        organisationId,
        membership.id,
        this.startOfDayInZone(now, zone),
      );
      if (workedToday >= limits.dailyLimitHours * 3600) {
        throw new ForbiddenException(
          `You have reached your daily limit of ${limits.dailyLimitHours} hours.`,
        );
      }
    }

    if (limits.weeklyLimitHours !== null) {
      const workedThisWeek = await this.workedSecondsSince(
        organisationId,
        membership.id,
        await this.startOfWeekInZone(organisationId, now, zone, organisations),
      );
      if (workedThisWeek >= limits.weeklyLimitHours * 3600) {
        throw new ForbiddenException(
          `You have reached your weekly limit of ${limits.weeklyLimitHours} hours.`,
        );
      }
    }
  }

  /**
   * Ends a running timer that has crossed a ceiling, and says which. The
   * clients poll constantly, so this is where a limit bites rather than at
   * the next start. `undefined` when nothing was stopped — only the poll
   * that does the stopping reports it, so the modal shows once.
   */
  private async stopIfOverWorkTimeLimit(
    membership: Membership,
    organisationId: string,
    running: TimeEntry[],
    /** Shared with a caller that reads the Organisation too — see `organisationRow`. */
    organisations: OrganisationMemo = new Map(),
  ): Promise<WorkTimeLimitReached | undefined> {
    const limits = await this.workTimeLimitsFor(
      organisationId,
      membership,
      organisations,
    );
    if (limits.dailyLimitHours === null && limits.weeklyLimitHours === null) {
      return undefined;
    }

    const now = new Date();
    const zone = await this.organisationTimezone(organisationId, organisations);

    const over = async (
      limitHours: number | null,
      from: Date,
    ): Promise<boolean> =>
      limitHours !== null &&
      (await this.workedSecondsSince(organisationId, membership.id, from)) >=
        limitHours * 3600;

    let reached: WorkTimeLimitReached | undefined;
    if (await over(limits.dailyLimitHours, this.startOfDayInZone(now, zone))) {
      reached = { kind: 'daily', limitHours: limits.dailyLimitHours! };
    } else if (
      await over(
        limits.weeklyLimitHours,
        await this.startOfWeekInZone(organisationId, now, zone, organisations),
      )
    ) {
      reached = { kind: 'weekly', limitHours: limits.weeklyLimitHours! };
    }
    if (!reached) return undefined;

    // Nothing of ours to stop. Another client's poll got there first, so
    // report it anyway for a short while: the signal has to reach every
    // client, not just whichever one happened to poll first.
    if (running.length === 0) {
      const lastEnded = await this.timeEntries.findOne({
        where: { membershipId: membership.id },
        order: { endedAt: 'DESC' },
      });
      const endedAt = lastEnded?.endedAt?.getTime() ?? 0;
      return now.getTime() - endedAt <= LIMIT_NOTICE_WINDOW_MS
        ? reached
        : undefined;
    }

    const ids = running.map((entry) => entry.id);
    await this.dataSource.transaction(async (manager) => {
      // Pauses first, as suspending an Organisation does: an entry must
      // never end with one of its pauses still open.
      await manager.update(
        TimeEntryPause,
        { timeEntryId: In(ids), resumedAt: IsNull() },
        { resumedAt: now },
      );
      await manager.update(
        TimeEntry,
        { id: In(ids) },
        {
          endedAt: now,
          stopReason: reached.kind === 'daily' ? 'daily_limit' : 'weekly_limit',
        },
      );
      await this.auditLogService.record(manager, {
        action: 'time_entry.stopped_by_work_time_limit',
        organisationId,
        metadata: { timeEntryIds: ids, ...reached },
      });
    });
    return reached;
  }

  /** Each field is the member's own when set, the Organisation's otherwise. */
  private async workTimeLimitsFor(
    organisationId: string,
    membership: Membership,
    organisations: OrganisationMemo,
  ): Promise<WorkTimeLimits> {
    const organisation = await this.organisationRow(
      organisationId,
      organisations,
    );
    const settings = (organisation?.settings ?? {}) as Partial<WorkTimeLimits>;
    // pg hands `numeric` back as a string. `undefined` has to collapse to
    // null too: `Number(undefined)` is NaN, and a NaN limit compares false
    // against everything, silently switching the limit off.
    const own = (value: string | null | undefined): number | null =>
      value === null || value === undefined ? null : Number(value);

    return {
      expectedWorkDays:
        membership.expectedWorkDays ??
        settings.expectedWorkDays ??
        DEFAULT_WORK_TIME_LIMITS.expectedWorkDays,
      trackingDisabledDays:
        membership.trackingDisabledDays ??
        settings.trackingDisabledDays ??
        DEFAULT_WORK_TIME_LIMITS.trackingDisabledDays,
      expectedWeeklyHours:
        own(membership.expectedWeeklyHours) ??
        settings.expectedWeeklyHours ??
        null,
      weeklyLimitHours:
        own(membership.weeklyLimitHours) ?? settings.weeklyLimitHours ?? null,
      dailyLimitHours:
        own(membership.dailyLimitHours) ?? settings.dailyLimitHours ?? null,
    };
  }

  /** Union, not sum: two Devices running at once are one stretch of work. */
  private async workedSecondsSince(
    organisationId: string,
    membershipId: string,
    from: Date,
  ): Promise<number> {
    const entries = await this.timeEntries.find({
      where: {
        organisationId,
        membershipId,
        startedAt: MoreThanOrEqual(from),
      },
    });
    return this.unionWorkedSeconds(entries);
  }

  private async startOfWeekInZone(
    organisationId: string,
    now: Date,
    zone: string,
    organisations: OrganisationMemo,
  ): Promise<Date> {
    const organisation = await this.organisationRow(
      organisationId,
      organisations,
    );
    const weekStartsOn: WeekStart =
      (organisation?.settings as { weekStartsOn?: string } | undefined)
        ?.weekStartsOn === 'sunday'
        ? 'sunday'
        : 'monday';
    // Weekday and week start are worked out on the zone's own calendar
    // date. Reading the weekday off the zone's midnight with getDay() reads
    // it in the server's timezone instead, which put the week start on a
    // Tuesday for every organisation east of a UTC server. Stepping back by
    // calendar days rather than 24-hour blocks also survives a DST change
    // inside the week.
    const today = zonedParts(now, zone).dateKey;
    return startOfDateKeyInZone(weekStartOfKey(today, weekStartsOn), zone);
  }

  private async organisationTimezone(
    organisationId: string,
    organisations: OrganisationMemo,
  ): Promise<string> {
    const organisation = await this.organisationRow(
      organisationId,
      organisations,
    );
    const settings = organisation?.settings as
      { timezone?: string } | undefined;
    // UTC is the value every Organisation was created with, and the right
    // answer when the row has gone.
    return settings?.timezone ?? 'UTC';
  }

  /**
   * The Organisation row, read once per memo: a poll needs its limits, zone
   * and week start, and used to read the same row for each. The memo is
   * passed in rather than held on the service, which is a singleton: a Map
   * here would outlive every request and keep serving settings an admin had
   * already changed.
   */
  private async organisationRow(
    organisationId: string,
    organisations: OrganisationMemo,
  ): Promise<Organisation | null> {
    if (organisations.has(organisationId)) {
      return organisations.get(organisationId)!;
    }
    const organisation = await this.organisations.findOne({
      where: { id: organisationId },
    });
    organisations.set(organisationId, organisation);
    return organisation;
  }

  /**
   * Splits one entry, one calendar day at a time, until its `startedAt` is
   * within today — so a gap longer than one cron cycle (the server was
   * down, say) fully catches up in a single call rather than needing one
   * cron run per missed day. Each day's split is its own transaction (same
   * pattern as `switchTo`), re-reading the entry fresh each time in case it
   * was stopped manually in between.
   */
  private async splitAcrossDayBoundaries(
    entryId: string,
    todayStart: Date,
    zone: string,
  ): Promise<void> {
    for (;;) {
      const nextEntryId = await this.dataSource.transaction(async (manager) => {
        const entry = await manager.findOne(TimeEntry, {
          where: { id: entryId },
        });
        if (!entry || entry.endedAt !== null) {
          return null; // stopped manually, or already caught up
        }
        if (
          this.startOfDayInZone(entry.startedAt, zone).getTime() >=
          todayStart.getTime()
        ) {
          return null; // already within today
        }

        const boundary = this.startOfNextDayInZone(entry.startedAt, zone);
        if (boundary.getTime() <= entry.startedAt.getTime()) {
          // Should be unreachable — startOfNextDay always lands on the
          // day *after* startedAt's day — but guard anyway rather than
          // risk a zero/negative-duration entry.
          return null;
        }

        entry.endedAt = boundary;
        // A guess like the sweeper's, overruled the same way: the Device may
        // have stopped before this boundary and been unable to say so.
        if (entry.deviceId !== null) entry.closedAsAbandoned = true;
        await manager.save(entry);

        const next = await manager.save(
          manager.create(TimeEntry, {
            organisationId: entry.organisationId,
            membershipId: entry.membershipId,
            projectId: entry.projectId,
            taskId: entry.taskId,
            startedAt: boundary,
            endedAt: null,
            source: entry.source,
            deviceId: entry.deviceId,
            lastSeenAt: entry.lastSeenAt,
            // Only for a day the server heard about late, not one it saw live.
            reportedLateSeconds:
              entry.reportedLateSeconds &&
              boundary.getTime() < entry.createdAt.getTime()
                ? entry.reportedLateSeconds
                : null,
          }),
        );

        await this.auditLogService.record(manager, {
          action: 'time_entry.day_boundary_split',
          organisationId: entry.organisationId,
          metadata: {
            fromTimeEntryId: entry.id,
            toTimeEntryId: next.id,
            boundary: boundary.toISOString(),
          },
        });

        return next.id;
      });

      if (!nextEntryId) return;
      entryId = nextEntryId;
    }
  }

  /**
   * The instant a calendar day begins in `zone`.
   *
   * By correction, not arithmetic: the offset is the thing being solved
   * for, so it cannot simply be added. Re-reading the clock at a guess and
   * shifting by the difference converges in two passes, DST included.
   */
  private startOfDayInZone(at: Date, zone: string): Date {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(at);
    const get = (type: string): number =>
      Number(parts.find((part) => part.type === type)?.value ?? 0);
    const wanted = Date.UTC(get('year'), get('month') - 1, get('day'));

    let guess = wanted;
    for (let pass = 0; pass < 2; pass += 1) {
      guess += wanted - this.readClockAsUtc(new Date(guess), zone);
    }
    return new Date(guess);
  }

  /** The zone's wall clock read back as if it were UTC, so two can subtract. */
  private readClockAsUtc(at: Date, zone: string): number {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).formatToParts(at);
    const get = (type: string): number =>
      Number(parts.find((part) => part.type === type)?.value ?? 0);
    // Midnight can come back as hour 24 under hourCycle h24.
    return Date.UTC(
      get('year'),
      get('month') - 1,
      get('day'),
      get('hour') % 24,
      get('minute'),
      get('second'),
    );
  }

  /** The instant the day after `at`'s own day begins, in `zone`. */
  private startOfNextDayInZone(at: Date, zone: string): Date {
    const dayStart = this.startOfDayInZone(at, zone);
    // A day is 23, 24 or 25 hours long, so step well past it and take that
    // day's own start rather than adding a fixed 24.
    return this.startOfDayInZone(
      new Date(dayStart.getTime() + 36 * 60 * 60 * 1000),
      zone,
    );
  }

  /**
   * Directly logs a completed span with an explicit start/end rather than
   * running a live timer. Needs Modify time (always true for an admin; the
   * gate lives in `resolveManualEntryTarget`). `dto.membershipId` puts the
   * span on someone else's timesheet.
   */
  async createManual(
    organisationId: string,
    userId: string,
    projectId: string | null,
    dto: CreateManualTimeEntryDto,
  ): Promise<TimeEntrySummary> {
    const { membership, task } = await this.resolveManualEntryTarget(
      organisationId,
      userId,
      projectId,
      dto.taskId,
      dto.membershipId,
    );
    await this.assertReasonGiven(organisationId, dto.reason);

    const startedAt = new Date(dto.startedAt);
    const endedAt = new Date(dto.endedAt);
    this.assertValidRange(startedAt, endedAt);
    // Editing has always refused an overlap; creating never did, so a span
    // could be typed that editing then would not let you keep.
    const clashes = await this.findOverlaps(
      membership.id,
      null,
      [],
      startedAt,
      endedAt,
      'manual',
    );
    if (clashes.length > 0) {
      if (!dto.merge) throw this.overlapConflict(clashes, 'manual');
      return await this.merge({
        organisationId,
        userId,
        membershipId: membership.id,
        deviceId: null,
        scope: 'manual',
        startedAt,
        endedAt,
        projectId,
        taskId: task?.id ?? null,
        edited: null,
        clashes,
        reason: dto.reason,
      });
    }

    const entry = this.timeEntries.create({
      organisationId,
      membershipId: membership.id,
      projectId,
      taskId: task?.id ?? null,
      startedAt,
      endedAt,
      source: TimeEntrySource.MANUAL,
      type: TimeEntryType.MANUAL,
      deviceId: null,
    });
    const saved = await this.timeEntries.save(entry);

    await this.dataSource.transaction(async (manager) => {
      await this.auditLogService.record(manager, {
        action: 'time_entry.created_manually',
        organisationId,
        actorUserId: userId,
        metadata: {
          timeEntryId: saved.id,
          membershipId: membership.id,
          projectId,
          taskId: task?.id ?? null,
          startedAt,
          endedAt,
          // The report reads `metadata.reason` for every action; without
          // this, every `add` row in it was permanently blank.
          reason: dto.reason ?? null,
        },
      });
    });

    return await this.toSummary(saved);
  }

  /**
   * Edits a Time entry: needs Modify time, and only on a timesheet the
   * editor can see — see `canEditEntry`.
   *
   * An unstopped entry (`endedAt IS NULL`, which a *paused* one also is)
   * can still have its Project, Task and start corrected, and the timer
   * keeps running. Only `endedAt` is refused on a ticking one: setting it
   * here would end the timer without emitting `time_entry.stopped`, leaving
   * no account of how it ended — use `stop`. A new start for it can't be in
   * the future, overlap another entry up to now, or pass its first pause
   * (see `assertRunningStartFits`).
   *
   * Moving an unstopped entry to another Project takes the time already
   * accrued with it; nothing is split at the edit point (see `split`).
   *
   * Moving a boundary **deletes** the captures left outside the new span
   * unless another entry covers them (see `CaptureCleanupService`), so only
   * activity recorded during the entry as it now stands survives. The new
   * span must also not overlap another of this person's entries — one
   * moment can't belong to two of them.
   */
  async update(
    organisationId: string,
    userId: string,
    timeEntryId: string,
    dto: UpdateTimeEntryDto,
  ): Promise<TimeEntrySummary> {
    const membership = await this.getActiveMembership(organisationId, userId);
    const entry = await this.timeEntries.findOne({
      where: { id: timeEntryId, organisationId },
    });
    if (!entry) {
      throw new NotFoundException('Time entry not found.');
    }
    if (
      !(await this.canEditEntry(membership, organisationId, entry.membershipId))
    ) {
      throw new ForbiddenException(
        'You do not have permission to edit this time entry.',
      );
    }
    await this.assertReasonGiven(organisationId, dto.reason);
    // A paused entry isn't accruing, so giving it an end just closes it where
    // it already left off — allowed, and handled as a stop below. A *ticking*
    // one still refuses: ending a live timer here would leave no record of
    // how it ended, which is what `stop` is for.
    const openPause =
      entry.endedAt === null
        ? await this.timeEntryPauses.findOne({
            where: { timeEntryId: entry.id, resumedAt: IsNull() },
          })
        : null;
    if (entry.endedAt === null && dto.endedAt !== undefined && !openPause) {
      throw new ConflictException(
        'This timer is still running — pause or stop it before setting an end time.',
      );
    }

    const nextProjectId =
      dto.projectId !== undefined ? dto.projectId : entry.projectId;
    const projectChanged = nextProjectId !== entry.projectId;
    // A Task belongs to exactly one Project, so a Task from the old
    // Project can't carry over silently when the Project itself changes.
    const nextTaskId =
      dto.taskId !== undefined
        ? dto.taskId
        : projectChanged
          ? null
          : entry.taskId;

    if (projectChanged || (dto.taskId !== undefined && dto.taskId !== null)) {
      await this.validateStart(
        organisationId,
        userId,
        nextProjectId,
        nextTaskId ?? undefined,
      );
    }
    // The entry stays on its owner's timesheet, so the Project it moves to
    // must be one *they* can log time against, not just the editor — the
    // same rule as directing a manual entry at someone.
    if (
      projectChanged &&
      nextProjectId !== null &&
      entry.membershipId !== membership.id
    ) {
      const owner = await this.memberships.findOne({
        where: { id: entry.membershipId, organisationId },
      });
      if (!owner) {
        throw new NotFoundException('Member not found.');
      }
      try {
        await this.assertProjectAccess(owner, nextProjectId);
      } catch (error) {
        if (!(error instanceof ForbiddenException)) throw error;
        throw new ForbiddenException(
          "This member can't log time on that project, so their entry can't move there.",
        );
      }
    }

    const nextStartedAt = dto.startedAt
      ? new Date(dto.startedAt)
      : entry.startedAt;
    const nextEndedAt = dto.endedAt ? new Date(dto.endedAt) : entry.endedAt;
    if (nextEndedAt) {
      this.assertValidRange(nextStartedAt, nextEndedAt);
      // A manual entry is held to the stricter rule however it is reached,
      // so one cannot be edited into an overlap it could not be created
      // with.
      const scope: OverlapScope =
        entry.source === TimeEntrySource.MANUAL ? 'manual' : 'tracked';
      const clashes = await this.findOverlaps(
        entry.membershipId,
        entry.deviceId,
        [entry.id],
        nextStartedAt,
        nextEndedAt,
        scope,
      );
      if (clashes.length > 0) {
        if (!dto.merge) throw this.overlapConflict(clashes, scope);
        return await this.merge({
          organisationId,
          userId,
          membershipId: entry.membershipId,
          deviceId: entry.deviceId,
          scope,
          startedAt: nextStartedAt,
          endedAt: nextEndedAt,
          projectId: nextProjectId,
          taskId: nextTaskId,
          edited: entry,
          clashes,
          reason: dto.reason,
        });
      }
    } else {
      if (nextStartedAt.getTime() > Date.now()) {
        // No end to bracket the start against — but a future start would
        // still render as a negative elapsed time.
        throw new ConflictException('Start time cannot be in the future.');
      }
      if (nextStartedAt.getTime() !== entry.startedAt.getTime()) {
        await this.assertRunningStartFits(entry, nextStartedAt);
      }
    }

    const changed: Record<string, { from: unknown; to: unknown }> = {};
    if (projectChanged) {
      changed.projectId = { from: entry.projectId, to: nextProjectId };
    }
    if (nextTaskId !== entry.taskId) {
      changed.taskId = { from: entry.taskId, to: nextTaskId };
    }
    if (nextStartedAt.getTime() !== entry.startedAt.getTime()) {
      changed.startedAt = { from: entry.startedAt, to: nextStartedAt };
    }
    if (nextEndedAt?.getTime() !== entry.endedAt?.getTime()) {
      changed.endedAt = { from: entry.endedAt, to: nextEndedAt };
    }

    const previousSpan = {
      from: entry.startedAt,
      to: entry.endedAt ?? new Date(),
    };
    // Ending a paused entry closes its open pause at the same instant, the
    // same way `stop` does — otherwise the entry would end mid-pause and
    // report the break as worked time.
    if (openPause && nextEndedAt) {
      await this.closeOpenPause(this.timeEntryPauses, entry.id, nextEndedAt);
    }
    entry.projectId = nextProjectId;
    entry.taskId = nextTaskId;
    entry.startedAt = nextStartedAt;
    entry.endedAt = nextEndedAt;
    const saved = await this.timeEntries.save(entry);

    if (Object.keys(changed).length === 0) {
      return await this.toSummary(saved);
    }

    // Only a moved boundary can strand captures; a project or task change
    // leaves the covered span exactly as it was.
    const spanMoved = Boolean(changed.startedAt ?? changed.endedAt);

    const pruned = await this.dataSource.transaction(async (manager) => {
      const result = spanMoved
        ? await this.captureCleanup.pruneUncovered(
            manager,
            entry.membershipId,
            previousSpan,
          )
        : null;

      await this.auditLogService.record(manager, {
        action: 'time_entry.updated',
        organisationId,
        actorUserId: userId,
        metadata: {
          timeEntryId: saved.id,
          changed,
          ...(dto.reason ? { reason: dto.reason } : {}),
          ...(result ? { prunedCaptures: this.capturesSummary(result) } : {}),
        },
      });
      return result;
    });

    await this.captureCleanup.deleteStoredObjects(pruned?.storageKeys ?? []);

    return await this.toSummary(saved);
  }

  /**
   * Cuts one completed entry into two at `dto.at`, so a span covering two
   * different pieces of work can be attributed separately instead of being
   * deleted and retyped.
   *
   * The original survives as the *first* half, keeping its id — pause rows
   * point at it and earlier AuditLog entries name it — with only its
   * `endedAt` moved back. The second half is a new row inheriting Project,
   * Task, source and Device.
   *
   * Same permission as editing (`canEditEntry`). An unstopped entry can't be split: with no
   * end, the second half would have no span.
   */
  async split(
    organisationId: string,
    userId: string,
    timeEntryId: string,
    dto: SplitTimeEntryDto,
  ): Promise<{ first: TimeEntrySummary; second: TimeEntrySummary }> {
    const membership = await this.getActiveMembership(organisationId, userId);
    const entry = await this.timeEntries.findOne({
      where: { id: timeEntryId, organisationId },
    });
    if (!entry) {
      throw new NotFoundException('Time entry not found.');
    }
    if (
      !(await this.canEditEntry(membership, organisationId, entry.membershipId))
    ) {
      throw new ForbiddenException(
        'You do not have permission to split this time entry.',
      );
    }
    if (entry.endedAt === null) {
      throw new ConflictException(
        'This timer has not stopped yet — stop it before splitting.',
      );
    }

    const at = new Date(dto.at);
    if (
      at.getTime() <= entry.startedAt.getTime() ||
      at.getTime() >= entry.endedAt.getTime()
    ) {
      throw new ConflictException(
        'The split point must fall between the start and end of the entry.',
      );
    }

    const originalEndedAt = entry.endedAt;

    const { first, second } = await this.dataSource.transaction(
      async (manager) => {
        const secondHalf = await manager.save(
          manager.create(TimeEntry, {
            organisationId,
            membershipId: entry.membershipId,
            projectId: entry.projectId,
            taskId: entry.taskId,
            startedAt: at,
            endedAt: originalEndedAt,
            source: entry.source,
            deviceId: entry.deviceId,
            reportedLateSeconds: entry.reportedLateSeconds,
            // The tapped stop now ends this half (ADR-0042), and so does
            // whatever ended it.
            ...locationColumns('stop', readLocation(entry, 'stop')),
            stopReason: entry.stopReason,
          }),
        );

        entry.endedAt = at;
        entry.stopReason = null;
        Object.assign(entry, locationColumns('stop', null));
        const firstHalf = await manager.save(entry);

        await this.movePausesAcrossSplit(
          manager,
          organisationId,
          entry.id,
          secondHalf.id,
          at,
        );

        await this.auditLogService.record(manager, {
          action: 'time_entry.split',
          organisationId,
          actorUserId: userId,
          metadata: {
            timeEntryId: entry.id,
            newTimeEntryId: secondHalf.id,
            at,
            originalEndedAt,
          },
        });

        return { first: firstHalf, second: secondHalf };
      },
    );

    return {
      first: await this.toSummary(first),
      second: await this.toSummary(second),
    };
  }

  /**
   * Cuts a typed range `[from, to)` out of one stopped entry. `remove` drops
   * the range and keeps the time either side as separate entries; `split`
   * keeps all three pieces (before, the range, after) so the middle one can
   * be moved to another Project. A range touching either end of the entry
   * leaves no piece on that side.
   *
   * Built from the same cut `split` makes, twice: first at `to`, then at
   * `from`, each moving the pauses after it onto the new piece. The original
   * row stays the earliest piece, keeping its id. Removing the range then
   * deletes the middle piece and the captures nothing else covers, like
   * `remove`, and needs a reason when the organisation requires one.
   *
   * Same permission as editing (`canEditEntry`).
   */
  async cutRange(
    organisationId: string,
    userId: string,
    timeEntryId: string,
    dto: CutTimeEntryRangeDto,
  ): Promise<{ entries: TimeEntrySummary[] }> {
    const membership = await this.getActiveMembership(organisationId, userId);
    const entry = await this.timeEntries.findOne({
      where: { id: timeEntryId, organisationId },
    });
    if (!entry) {
      throw new NotFoundException('Time entry not found.');
    }
    if (
      !(await this.canEditEntry(membership, organisationId, entry.membershipId))
    ) {
      throw new ForbiddenException(
        'You do not have permission to change this time entry.',
      );
    }
    if (entry.endedAt === null) {
      throw new ConflictException(
        'This timer has not stopped yet — stop it before cutting time out of it.',
      );
    }
    if (dto.mode === 'remove') {
      await this.assertReasonGiven(organisationId, dto.reason);
    }

    const from = new Date(dto.from);
    const to = new Date(dto.to);
    const originalStartedAt = entry.startedAt;
    const originalEndedAt = entry.endedAt;
    if (to.getTime() <= from.getTime()) {
      throw new ConflictException('The range must end after it starts.');
    }
    if (
      from.getTime() < originalStartedAt.getTime() ||
      to.getTime() > originalEndedAt.getTime()
    ) {
      throw new ConflictException(
        'The range must fall between the start and end of the entry.',
      );
    }
    if (
      from.getTime() === originalStartedAt.getTime() &&
      to.getTime() === originalEndedAt.getTime()
    ) {
      throw new ConflictException(
        dto.mode === 'remove'
          ? 'The range covers the whole entry — delete the entry instead.'
          : 'The range covers the whole entry, so there is nothing to split.',
      );
    }

    // Whichever piece ends at the original end carries the tapped stop's
    // location (ADR-0042); a removed piece takes its stamp with it.
    const stopStamp = readLocation(entry, 'stop');
    // Likewise why it ended, read before the entry itself is shortened.
    const originalStopReason = entry.stopReason;
    const piece = (
      manager: EntityManager,
      startedAt: Date,
      endedAt: Date,
      stop: LocationStamp | null = null,
    ) =>
      manager.save(
        manager.create(TimeEntry, {
          organisationId,
          membershipId: entry.membershipId,
          projectId: entry.projectId,
          taskId: entry.taskId,
          startedAt,
          endedAt,
          source: entry.source,
          type: entry.type,
          deviceId: entry.deviceId,
          reportedLateSeconds: entry.reportedLateSeconds,
          ...locationColumns('stop', stop),
          stopReason:
            endedAt.getTime() === originalEndedAt.getTime()
              ? originalStopReason
              : null,
        }),
      );

    const { kept, pruned } = await this.dataSource.transaction(
      async (manager) => {
        let after: TimeEntry | null = null;
        if (to.getTime() < originalEndedAt.getTime()) {
          after = await piece(manager, to, originalEndedAt, stopStamp);
          entry.endedAt = to;
          entry.stopReason = null;
          Object.assign(entry, locationColumns('stop', null));
          await manager.save(entry);
          await this.movePausesAcrossSplit(
            manager,
            organisationId,
            entry.id,
            after.id,
            to,
          );
        }

        let before: TimeEntry | null = null;
        let middle: TimeEntry = entry;
        if (from.getTime() > originalStartedAt.getTime()) {
          middle = await piece(
            manager,
            from,
            to,
            after === null ? stopStamp : null,
          );
          entry.endedAt = from;
          entry.stopReason = null;
          Object.assign(entry, locationColumns('stop', null));
          before = await manager.save(entry);
          await this.movePausesAcrossSplit(
            manager,
            organisationId,
            entry.id,
            middle.id,
            from,
          );
        }

        let result: PrunedCaptures | null = null;
        if (dto.mode === 'remove') {
          await manager.delete(TimeEntry, { id: middle.id });
          result = await this.captureCleanup.pruneUncovered(
            manager,
            entry.membershipId,
            { from, to },
          );
        }

        const keptPieces = [
          before,
          dto.mode === 'split' ? middle : null,
          after,
        ].filter((value): value is TimeEntry => value !== null);

        await this.auditLogService.record(manager, {
          action:
            dto.mode === 'remove'
              ? 'time_entry.range_removed'
              : 'time_entry.split',
          organisationId,
          actorUserId: userId,
          metadata: {
            timeEntryId: entry.id,
            // The removed span, shaped like a deletion's snapshot so the
            // Manual time edits report can read it the same way.
            membershipId: entry.membershipId,
            projectId: entry.projectId,
            taskId: entry.taskId,
            startedAt: from,
            endedAt: to,
            originalStartedAt,
            originalEndedAt,
            resultingTimeEntryIds: keptPieces.map((kept) => kept.id),
            ...(dto.reason ? { reason: dto.reason } : {}),
            ...(result ? { prunedCaptures: this.capturesSummary(result) } : {}),
          },
        });

        return { kept: keptPieces, pruned: result };
      },
    );

    await this.captureCleanup.deleteStoredObjects(pruned?.storageKeys ?? []);
    return {
      entries: await Promise.all(kept.map((kept) => this.toSummary(kept))),
    };
  }

  /**
   * Re-homes pause spans either side of a split point: spans wholly after
   * the cut move to the new entry, and one straddling it becomes two — so
   * each half's paused time still matches the span it now covers.
   */
  private async movePausesAcrossSplit(
    manager: EntityManager,
    organisationId: string,
    firstHalfId: string,
    secondHalfId: string,
    at: Date,
  ): Promise<void> {
    const pauses = await manager.find(TimeEntryPause, {
      where: { timeEntryId: firstHalfId },
    });

    for (const pause of pauses) {
      const pausedAtMs = pause.pausedAt.getTime();
      // The entry is stopped, so every span here is closed; the fallback
      // only guards the type.
      const resumedAtMs = pause.resumedAt?.getTime() ?? pausedAtMs;

      if (pausedAtMs >= at.getTime()) {
        pause.timeEntryId = secondHalfId;
        await manager.save(pause);
        continue;
      }

      if (resumedAtMs > at.getTime()) {
        await manager.save(
          manager.create(TimeEntryPause, {
            organisationId,
            timeEntryId: secondHalfId,
            pausedAt: at,
            resumedAt: pause.resumedAt,
          }),
        );
        pause.resumedAt = at;
        await manager.save(pause);
      }
    }
  }

  /**
   * Deletes a Time entry outright — the row really goes, so no read path
   * needs a `deletedAt` filter it could forget. `time_entry_pauses` rows
   * follow via their own `onDelete: 'CASCADE'`, and the app events, URL
   * sessions and screenshots captured during its span go with it unless
   * another entry still covers them (see `CaptureCleanupService`): capture
   * only runs because a timer is running, so activity recorded for an entry
   * that turned out to be wrong is wrong too.
   *
   * Its own entries always, anyone's for an admin — see `canDeleteEntry`,
   * which is wider than the edit rule.
   *
   * The `time_entry.deleted` audit row therefore snapshots the whole entry
   * rather than referencing an id that no longer resolves, plus the
   * caller's `reason` when one was given.
   *
   * An unstopped entry can go too: deleting the row frees that person's
   * one-running-timer slot with it, and a desktop agent polling
   * `/device/time-entries/current` then finds none — the state it already
   * handles when a timer is stopped server-side.
   */
  async remove(
    organisationId: string,
    userId: string,
    timeEntryId: string,
    dto: DeleteTimeEntryDto = {},
  ): Promise<void> {
    const membership = await this.getActiveMembership(organisationId, userId);
    const entry = await this.timeEntries.findOne({
      where: { id: timeEntryId, organisationId },
    });
    if (!entry) {
      throw new NotFoundException('Time entry not found.');
    }
    if (!this.canDeleteEntry(membership, entry.membershipId)) {
      throw new ForbiddenException(
        "You can only delete your own time entries — an admin can delete anyone's.",
      );
    }
    await this.assertReasonGiven(organisationId, dto.reason);
    const span = { from: entry.startedAt, to: entry.endedAt ?? new Date() };

    // Snapshot, delete and prune in one transaction so a deleted entry can
    // never exist without its audit trail, nor the reverse. The prune runs
    // after the delete so coverage no longer counts this entry.
    const pruned = await this.dataSource.transaction(async (manager) => {
      await manager.delete(TimeEntry, { id: entry.id });
      const result = await this.captureCleanup.pruneUncovered(
        manager,
        entry.membershipId,
        span,
      );

      await this.auditLogService.record(manager, {
        action: 'time_entry.deleted',
        organisationId,
        actorUserId: userId,
        metadata: {
          timeEntryId: entry.id,
          membershipId: entry.membershipId,
          projectId: entry.projectId,
          taskId: entry.taskId,
          startedAt: entry.startedAt,
          endedAt: entry.endedAt,
          source: entry.source,
          deviceId: entry.deviceId,
          prunedCaptures: this.capturesSummary(result),
          // Only present when the caller gave one — see DeleteTimeEntryDto
          // for why it isn't mandatory.
          ...(dto.reason ? { reason: dto.reason } : {}),
        },
      });
      return result;
    });

    await this.captureCleanup.deleteStoredObjects(pruned.storageKeys);
  }

  /**
   * A new start for an entry that hasn't stopped (running or paused). It
   * has no end yet, so the span it will claim runs to "now":
   *
   * - It must not overlap another entry. Moving a running timer's start
   *   earlier over time already tracked would count that time twice.
   * - It must not pass the timer's first pause. Pauses are subtracted from
   *   the entry's duration, so one left before the start would take away
   *   time the entry no longer covers.
   */
  private async assertRunningStartFits(
    entry: TimeEntry,
    nextStartedAt: Date,
  ): Promise<void> {
    const firstPause = await this.timeEntryPauses.findOne({
      where: { timeEntryId: entry.id },
      order: { pausedAt: 'ASC' },
    });
    if (firstPause && nextStartedAt.getTime() > firstPause.pausedAt.getTime()) {
      throw new ConflictException(
        'Start time must be before this timer was first paused.',
      );
    }
    const scope: OverlapScope =
      entry.source === TimeEntrySource.MANUAL ? 'manual' : 'tracked';
    const clashes = await this.findOverlaps(
      entry.membershipId,
      entry.deviceId,
      [entry.id],
      nextStartedAt,
      new Date(),
      scope,
    );
    if (clashes.length > 0) {
      // Never offered as a merge: this entry is the running one, with no end
      // to merge up to, however finished the entries it ran into are.
      throw this.overlapConflict(clashes, scope, { mergeable: false });
    }
  }

  /**
   * Rejects a span that would sit on top of another of this person's
   * entries. Touching endpoints are fine — one entry ending exactly where
   * the next begins is adjacency, not overlap, and is what `switch`
   * produces — so the comparison is strict at both ends.
   *
   * An entry that hasn't stopped counts as occupying everything from its
   * start, since there is no end yet to bound it.
   */
  private async assertNoOverlap(
    membershipId: string,
    deviceId: string | null,
    /** The entry being edited, excluded from the search. Null when creating
     * one, where there is nothing yet to exclude — an empty string here
     * reaches Postgres as a uuid and is rejected outright. */
    timeEntryId: string | null,
    startedAt: Date,
    endedAt: Date,
    scope: OverlapScope,
  ): Promise<void> {
    const clashes = await this.findOverlaps(
      membershipId,
      deviceId,
      timeEntryId === null ? [] : [timeEntryId],
      startedAt,
      endedAt,
      scope,
    );
    if (clashes.length > 0) {
      throw this.overlapConflict(clashes, scope);
    }
  }

  /**
   * Every entry `[startedAt, endedAt)` overlaps on the same timeline, oldest
   * first, with its Project loaded so the refusal can name it.
   */
  private async findOverlaps(
    membershipId: string,
    deviceId: string | null,
    excludeIds: string[],
    startedAt: Date,
    endedAt: Date,
    scope: OverlapScope,
  ): Promise<TimeEntry[]> {
    const where = this.overlapWhere(
      membershipId,
      deviceId,
      excludeIds,
      startedAt,
      endedAt,
      scope,
    );
    // One row answers the common case, no overlap at all; the full list is
    // only fetched to name the clashes.
    const first = await this.timeEntries.findOne({ where });
    if (!first) return [];
    const all = await this.timeEntries.find({
      where,
      relations: { project: true },
      order: { startedAt: 'ASC' },
    });
    return all.length > 0 ? all : [first];
  }

  private overlapWhere(
    membershipId: string,
    deviceId: string | null,
    excludeIds: string[],
    startedAt: Date,
    endedAt: Date,
    scope: OverlapScope,
  ): FindOptionsWhere<TimeEntry>[] {
    // Two scopes, because two different things are being prevented.
    //
    // A *tracked* entry is scoped to its Device, mirroring the running-timer
    // index: one machine cannot be in two places at once, but a laptop and a
    // desktop genuinely can, and that overlap is the normal state ADR-0022
    // supports. `IsNull()` rather than `deviceId` matches the index's NULLS
    // NOT DISTINCT — entries with no Device are all "the web", one timeline.
    //
    // A *manual* entry is scoped to the person, every Device included.
    // Nobody is in two places while typing a timesheet, so hours typed over
    // hours already tracked are a double-count rather than parallel work —
    // and the Device rule would miss it entirely, since a manual entry has
    // no Device and a tracked one does.
    const deviceScope =
      scope === 'manual'
        ? {}
        : { deviceId: deviceId === null ? IsNull() : Equal(deviceId) };
    const sameTimeline = {
      membershipId,
      ...deviceScope,
      ...(excludeIds.length === 0
        ? {}
        : {
            id:
              excludeIds.length === 1
                ? Not(excludeIds[0])
                : Not(In(excludeIds)),
          }),
    };
    return [
      {
        ...sameTimeline,
        startedAt: LessThan(endedAt),
        endedAt: MoreThan(startedAt),
      },
      {
        ...sameTimeline,
        startedAt: LessThan(endedAt),
        endedAt: IsNull(),
      },
    ];
  }

  /**
   * The refusal for an overlap, naming each entry in the way so the form can
   * say which ones clash and offer to merge them (see `merge`). `canMerge`
   * is false when one of them is still running, or when the entry being
   * saved is (`mergeable: false`): a running entry has no end to merge up to.
   */
  private overlapConflict(
    clashes: TimeEntry[],
    scope: OverlapScope,
    { mergeable = true }: { mergeable?: boolean } = {},
  ): ConflictException {
    return new ConflictException({
      statusCode: 409,
      error: 'Conflict',
      message:
        scope === 'manual'
          ? 'These times overlap time already tracked for this person. Adjust the times so they do not cover the same period.'
          : 'These times overlap another time entry from the same device — one machine cannot track two entries at once. Adjust the times so they do not cover the same period.',
      overlaps: clashes.map((clash) => ({
        id: clash.id,
        projectName: clash.project?.name ?? null,
        startedAt: clash.startedAt,
        endedAt: clash.endedAt,
      })),
      canMerge: mergeable && clashes.every((clash) => clash.endedAt !== null),
    });
  }

  /**
   * Saves a span (a new manual entry, or an edit) by merging it with every
   * entry it overlaps into one entry, instead of refusing.
   *
   * - The merged entry runs from the earliest start to the latest end, and
   *   takes the Project and Task chosen in the form.
   * - It keeps a tracked entry's row (its id, Device and source) when any
   *   piece was tracked, so its screenshots and activity stay attached; it is
   *   manual only when every piece was. The span only grows, so no capture
   *   falls outside it.
   * - Its pauses become the gaps where *no* piece was working, so merging
   *   never counts time twice and never turns a break into worked time.
   * - Anything the grown span now reaches on the same timeline is merged
   *   too, so the result never overlaps a neighbour it skipped.
   * - A running entry can't be merged: it has no end yet. Edit its start
   *   instead (ADR-0035).
   */
  private async merge(params: {
    organisationId: string;
    userId: string;
    membershipId: string;
    deviceId: string | null;
    scope: OverlapScope;
    startedAt: Date;
    endedAt: Date;
    projectId: string | null;
    taskId: string | null;
    /** The entry being edited, as it was before this edit; null when adding. */
    edited: TimeEntry | null;
    clashes: TimeEntry[];
    reason?: string;
  }): Promise<TimeEntrySummary> {
    const { organisationId, userId, membershipId, edited } = params;
    const now = new Date();

    const pieces = new Map(params.clashes.map((clash) => [clash.id, clash]));
    let start = params.startedAt.getTime();
    let end = params.endedAt.getTime();
    const widen = (entry: TimeEntry) => {
      start = Math.min(start, entry.startedAt.getTime());
      end = Math.max(end, (entry.endedAt ?? now).getTime());
    };
    params.clashes.forEach(widen);
    for (let round = 0; round < MERGE_MAX_ROUNDS; round++) {
      const reached = await this.timeEntries.find({
        where: this.overlapWhere(
          membershipId,
          params.deviceId,
          [...pieces.keys(), ...(edited ? [edited.id] : [])],
          new Date(start),
          new Date(end),
          params.scope,
        ),
      });
      if (reached.length === 0) break;
      for (const entry of reached) {
        pieces.set(entry.id, entry);
        widen(entry);
      }
    }

    const clashes = [...pieces.values()];
    if (clashes.some((clash) => clash.endedAt === null)) {
      throw new ConflictException(
        "One of the overlapping entries is still running, so they can't be merged. Stop it first, or edit its start time instead.",
      );
    }

    const ids = [...clashes.map((clash) => clash.id)];
    if (edited) ids.push(edited.id);
    const pausesByEntry = groupPausesByEntry(
      await this.timeEntryPauses.find({ where: { timeEntryId: In(ids) } }),
    );
    const activeOf = (
      entry: Pick<TimeEntry, 'startedAt' | 'endedAt'>,
      id?: string,
    ) => activeIntervals(entry, id ? (pausesByEntry.get(id) ?? []) : [], now);
    const clashActive = clashes.flatMap((clash) => activeOf(clash, clash.id));
    const savedActive = activeOf(
      { startedAt: params.startedAt, endedAt: params.endedAt },
      edited?.id,
    );
    const workedBefore = unionSeconds([
      ...clashActive,
      ...(edited ? activeOf(edited, edited.id) : []),
    ]);
    const workedAfter = [...clashActive, ...savedActive];
    const gaps = gapsWithin({ start, end }, workedAfter);

    const candidates = edited ? [edited, ...clashes] : clashes;
    const byStart = (a: TimeEntry, b: TimeEntry) =>
      a.startedAt.getTime() - b.startedAt.getTime();
    const survivor =
      candidates
        .filter((entry) => entry.source !== TimeEntrySource.MANUAL)
        .sort(byStart)[0] ??
      edited ??
      [...clashes].sort(byStart)[0];
    const mergedIds = candidates
      .filter((entry) => entry.id !== survivor.id)
      .map((entry) => entry.id);
    const editedSpan = edited
      ? { from: edited.startedAt, to: edited.endedAt ?? now }
      : null;
    const startedAt = new Date(start);
    const endedAt = new Date(end);
    const reportedLate = candidates.flatMap((entry) =>
      typeof entry.reportedLateSeconds === 'number'
        ? [entry.reportedLateSeconds]
        : [],
    );
    // The merged entry keeps a tap's location only where that tap still
    // bounds it: the start of whichever piece began it, the stop of
    // whichever ended it (ADR-0042). Never one picked from the middle.
    const startStamp =
      candidates
        .filter((entry) => entry.startedAt.getTime() === start)
        .map((entry) => readLocation(entry, 'start'))
        .find((stamp) => stamp !== null) ?? null;
    const stopStamp =
      candidates
        .filter((entry) => entry.endedAt?.getTime() === end)
        .map((entry) => readLocation(entry, 'stop'))
        .find((stamp) => stamp !== null) ?? null;
    // Why it ended belongs to whichever piece ends the merged entry.
    const endingStopReason =
      candidates
        .filter((entry) => entry.endedAt?.getTime() === end)
        .map((entry) => entry.stopReason ?? null)
        .find((reason) => reason !== null) ?? null;

    const pruned = await this.dataSource.transaction(async (manager) => {
      await manager.delete(TimeEntryPause, { timeEntryId: In(ids) });
      if (mergedIds.length > 0) {
        await manager.delete(TimeEntry, { id: In(mergedIds) });
      }
      // `update`, not `save`: a loaded `project` relation would otherwise
      // win over the new `projectId`.
      await manager.update(
        TimeEntry,
        { id: survivor.id },
        {
          startedAt,
          endedAt,
          projectId: params.projectId,
          taskId: params.taskId,
          // Untouched unless one of the pieces was ended by Hi Day.
          ...(candidates.some((entry) => entry.stopReason)
            ? { stopReason: endingStopReason }
            : {}),
          // A merge must not clear the tag any of its pieces carried.
          ...(reportedLate.length
            ? { reportedLateSeconds: Math.max(...reportedLate) }
            : {}),
          // Untouched unless one of the pieces came from a phone.
          ...(candidates.some(
            (entry) =>
              readLocation(entry, 'start') || readLocation(entry, 'stop'),
          )
            ? {
                ...locationColumns('start', startStamp),
                ...locationColumns('stop', stopStamp),
              }
            : {}),
        },
      );
      for (const gap of gaps) {
        await manager.save(
          manager.create(TimeEntryPause, {
            organisationId,
            timeEntryId: survivor.id,
            pausedAt: new Date(gap.start),
            resumedAt: new Date(gap.end),
          }),
        );
      }
      // Only the edited entry can have given up time outside the merged
      // span; every other piece lies inside it.
      const result = editedSpan
        ? await this.captureCleanup.pruneUncovered(
            manager,
            membershipId,
            editedSpan,
          )
        : null;

      await this.auditLogService.record(manager, {
        action: 'time_entry.merged',
        organisationId,
        actorUserId: userId,
        metadata: {
          timeEntryId: survivor.id,
          mergedTimeEntryIds: mergedIds,
          membershipId,
          projectId: params.projectId,
          taskId: params.taskId,
          startedAt,
          endedAt,
          // What the merge added to the person's worked time, counted once:
          // the Manual time edits report shows this as the change.
          addedSeconds: unionSeconds(workedAfter) - workedBefore,
          origin: edited ? 'edit' : 'add',
          reason: params.reason ?? null,
          ...(result ? { prunedCaptures: this.capturesSummary(result) } : {}),
        },
      });
      return result;
    });

    await this.captureCleanup.deleteStoredObjects(pruned?.storageKeys ?? []);
    const saved = await this.timeEntries.findOne({
      where: { id: survivor.id, organisationId },
    });
    return await this.toSummary(saved!);
  }

  /** Through the shared resolver so this and the agent's settings poll
   * cannot disagree, and off repositories this service already holds —
   * OrganisationsModule imports TimeEntriesModule, so depending on it here
   * would make the cycle real. */
  private async isActivityRecordedFor(
    organisationId: string,
    membershipId: string,
  ): Promise<boolean> {
    const [organisation, membership] = await Promise.all([
      this.organisations.findOne({ where: { id: organisationId } }),
      this.memberships.findOne({ where: { id: membershipId } }),
    ]);
    const settings = (organisation?.settings ?? {}) as {
      activityTrackingEnabled?: boolean;
    };
    return resolveActivityTrackingEnabled(
      settings.activityTrackingEnabled,
      membership?.activityTrackingEnabled,
    );
  }

  /**
   * Average keyboard/mouse activity per entry, 0-100.
   *
   * Samples cover fixed 10-minute periods that rarely line up with an
   * entry's boundaries, so each is weighted by how much of it actually falls
   * inside the entry — a period half outside counts half. An entry no sample
   * covers is absent from the map rather than reported as 0%, which would
   * read as "they did nothing" instead of "nothing was measured".
   *
   * A running entry is weighted up to now: periods close and upload
   * mid-timer, so waiting for the entry to stop dashed out a live row that
   * already had readings. The denominator is accumulated overlap, not the
   * entry's span, so the not-yet-sampled tail drags it neither way.
   */
  private async getActivityFor(
    membershipId: string,
    entries: TimeEntry[],
  ): Promise<Map<string, EntryActivity>> {
    if (entries.length === 0) return new Map();

    // No end to weight against, so now stands in — which also trims the
    // last sample, whose `periodEnd` can sit a segment past the present.
    const nowMs = Date.now();
    const endMsOf = (entry: TimeEntry): number =>
      entry.endedAt?.getTime() ?? nowMs;

    const from = new Date(
      Math.min(...entries.map((entry) => entry.startedAt.getTime())),
    );
    const to = new Date(Math.max(...entries.map(endMsOf)));

    const samples = await this.activitySamples.find({
      where: {
        membershipId,
        periodStart: LessThan(to),
        periodEnd: MoreThan(from),
      },
    });
    if (samples.length === 0) return new Map();

    const counted = samples.map((sample) => ({
      periodStart: sample.periodStart,
      periodEnd: sample.periodEnd,
      inputCounts: inputCountsOf(sample),
    }));
    const byEntry = new Map<string, EntryActivity>();
    for (const entry of entries) {
      let weighted = 0;
      let coveredMs = 0;
      for (const sample of samples) {
        const overlap =
          Math.min(endMsOf(entry), sample.periodEnd.getTime()) -
          Math.max(entry.startedAt.getTime(), sample.periodStart.getTime());
        if (overlap <= 0) continue;
        weighted += sample.activePercentage * overlap;
        coveredMs += overlap;
      }
      if (coveredMs > 0) {
        byEntry.set(entry.id, {
          percentage: Math.round(weighted / coveredMs),
          coveredSeconds: Math.round(coveredMs / 1000),
          // Shared out the same way: a period half inside the entry gives
          // it half its counts.
          inputCounts: inputCountsIn(counted, {
            start: entry.startedAt.getTime(),
            end: endMsOf(entry),
          }),
        });
      }
    }
    return byEntry;
  }

  /** The audit-facing shape of a prune: counts only, never storage keys. */
  private capturesSummary(pruned: PrunedCaptures): Record<string, number> {
    return {
      appEvents: pruned.appEvents,
      urlSessions: pruned.urlSessions,
      screenshots: pruned.screenshots,
    };
  }

  /**
   * Ends the caller's running timer, the same as `stop`.
   *
   * A Time entry is one unbroken worked span: play to stop. Pausing used to
   * punch a hole in an entry instead, which made its Duration disagree with
   * the Start-End it displayed — an entry paused overnight read as ten
   * hours of work for thirteen minutes of it — and left entries open across
   * midnight for the day-boundary splitter to tear into phantom rows.
   *
   * Kept as its own method rather than folded into `stop` so the agent and
   * the web keep their Pause control and their own audit action; what
   * changed is what it does. Pressing play afterwards starts a new entry.
   */
  async pause(
    organisationId: string,
    userId: string,
    deviceId: string | null,
    /** See `PauseTimeEntryDto.opId` — a pause is a stop, and replays alike. */
    options: { operationId?: string; stopReason?: unknown } = {},
  ): Promise<TimeEntrySummary> {
    return await this.stop(organisationId, userId, deviceId, undefined, {
      action: 'time_entry.paused',
      operationId: options.operationId,
      stopReason: options.stopReason,
    });
  }

  /**
   * Starts a fresh entry on whatever this Device was last tracking.
   *
   * There is nothing to resume any more — `pause` ends the entry — so this
   * does what pressing play does, picking the Project up from the last
   * entry stopped on this Device. Kept so an agent that has not updated
   * yet, which still calls pause then resume, keeps working rather than
   * stranding someone on a 404.
   */
  async resume(
    organisationId: string,
    userId: string,
    deviceId: string | null,
  ): Promise<TimeEntrySummary> {
    const membership = await this.getActiveMembership(organisationId, userId);

    const running = await this.timeEntries.findOne({
      where: this.runningForDevice(membership.id, deviceId),
    });
    if (running) {
      // Already tracking: nothing to start, and the caller's own view is
      // simply behind. Answering with the running entry re-syncs it.
      return await this.toSummary(running);
    }

    const last = await this.timeEntries.findOne({
      where: {
        membershipId: membership.id,
        deviceId: deviceId === null ? IsNull() : Equal(deviceId),
      },
      order: { endedAt: 'DESC' },
    });
    if (!last) {
      throw new NotFoundException('Nothing to resume on this device.');
    }

    return await this.start(
      organisationId,
      userId,
      last.projectId,
      last.taskId ?? undefined,
      last.source,
      deviceId,
    );
  }

  /**
   * Whether any Project has a timer running against it right now — checked
   * by ProjectsService before archiving, since an Archived project accepts
   * no changes at all and a live timer is very much an in-progress change.
   */
  async hasRunningEntryForProject(projectId: string): Promise<boolean> {
    const running = await this.timeEntries.findOne({
      where: { projectId, endedAt: IsNull() },
    });
    return running !== null;
  }

  /**
   * Whether a Project has any time logged against it at all — checked by
   * ProjectsService before deleting, since time entries feed payroll and
   * must never disappear along with their Project (archive it instead).
   */
  async hasEntriesForProject(projectId: string): Promise<boolean> {
    const entry = await this.timeEntries.findOne({ where: { projectId } });
    return entry !== null;
  }

  /**
   * Time is tracked against a Project exactly when Projects are enabled for
   * this person (their own override, else the Organisation's default): on,
   * every entry names one; off, none may. Checked on the server because
   * hiding the picker is only a courtesy.
   */
  private async assertProjectChoiceMatchesSetting(
    organisationId: string,
    membership: Membership,
    projectId: string | null,
    taskId: string | undefined,
  ): Promise<void> {
    const organisation = await this.organisations.findOne({
      where: { id: organisationId },
    });
    const enabled = resolveProjectsEnabled(
      (organisation?.settings as { projectsEnabled?: boolean } | undefined)
        ?.projectsEnabled,
      membership.projectsEnabled,
    );

    if (enabled && projectId === null) {
      throw new BadRequestException('Choose a project to track time against.');
    }
    if (!enabled && (projectId !== null || taskId)) {
      throw new BadRequestException(
        'Projects are not enabled for this organisation.',
      );
    }
  }

  private async validateStart(
    organisationId: string,
    userId: string,
    projectId: string | null,
    taskId: string | undefined,
  ): Promise<ValidatedStart> {
    const membership = await this.getActiveMembership(organisationId, userId);
    await this.assertProjectChoiceMatchesSetting(
      organisationId,
      membership,
      projectId,
      taskId,
    );
    if (projectId === null) return { membership, task: null };
    await this.assertProjectAccess(membership, projectId);

    const project = await this.projects.findOne({
      where: { id: projectId, organisationId },
    });
    if (!project) {
      throw new NotFoundException('Project not found.');
    }
    if (project.archivedAt) {
      throw new ConflictException(
        'This project is archived — unarchive it first to track time against it.',
      );
    }

    let task: Task | null = null;
    if (taskId) {
      task = await this.tasks.findOne({ where: { id: taskId, projectId } });
      if (!task) {
        throw new NotFoundException('Task not found.');
      }
      if (task.closedAt) {
        throw new ConflictException(
          'This task is closed — reopen it before tracking time against it.',
        );
      }
    }

    return { membership, task };
  }

  /**
   * Like `validateStart`, but for `createManual` specifically: resolves
   * which Membership the entry should be attributed to, after first
   * rejecting any caller who isn't an org admin. The entry lands on the
   * caller's own timesheet by default, or (when `targetMembershipId` names
   * someone else) that person's. The target still needs
   * their own access to the Project (checked via `assertProjectAccess`,
   * same as the caller) — delegation grants the *caller* extra reach, it
   * never lets them log time against a Project the target has no relation
   * to.
   */
  private async resolveManualEntryTarget(
    organisationId: string,
    userId: string,
    projectId: string | null,
    taskId: string | undefined,
    targetMembershipId: string | undefined,
  ): Promise<ValidatedStart> {
    const caller = await this.getActiveMembership(organisationId, userId);
    // Hand-authored hours are the ones no timer witnessed, so writing them
    // takes the same permission as rewriting them.
    if (!(await this.canModifyTime(caller, organisationId))) {
      throw new ForbiddenException(
        'You do not have permission to add a time entry manually.',
      );
    }
    await this.assertProjectChoiceMatchesSetting(
      organisationId,
      caller,
      projectId,
      taskId,
    );
    if (projectId !== null) await this.assertProjectAccess(caller, projectId);

    let membership = caller;
    if (targetMembershipId && targetMembershipId !== caller.id) {
      const reach = await this.assertCanLogTimeForOthers(caller, projectId);
      const target = await this.memberships.findOne({
        where: {
          id: targetMembershipId,
          organisationId,
          status: MembershipStatus.ACTIVE,
        },
      });
      if (!target) {
        throw new NotFoundException('Membership not found.');
      }
      // Either reach will do. An org admin/manager writes to whoever they
      // can see — the same bound as editing, so writing to someone's
      // timesheet is never wider than reading it. A project manager writes
      // to the people *on their Project* (`isOnProjectForItsManager`).
      const seen =
        reach.team &&
        (await this.canSeeMembership(caller, organisationId, target.id));
      const onProject =
        !seen &&
        reach.project &&
        projectId !== null &&
        (await this.isOnProjectForItsManager(target, projectId));
      if (!seen && !onProject) {
        throw new ForbiddenException(
          reach.team
            ? "You do not have access to this member's timesheet."
            : 'A project manager can only add time for members of their project.',
        );
      }
      if (projectId !== null) await this.assertProjectAccess(target, projectId);
      membership = target;
    }

    if (projectId === null) return { membership, task: null };

    const project = await this.projects.findOne({
      where: { id: projectId, organisationId },
    });
    if (!project) {
      throw new NotFoundException('Project not found.');
    }
    if (project.archivedAt) {
      throw new ConflictException(
        'This project is archived — unarchive it first to track time against it.',
      );
    }

    let task: Task | null = null;
    if (taskId) {
      task = await this.tasks.findOne({ where: { id: taskId, projectId } });
      if (!task) {
        throw new NotFoundException('Task not found.');
      }
      if (task.closedAt) {
        throw new ConflictException(
          'This task is closed — reopen it before tracking time against it.',
        );
      }
    }

    return { membership, task };
  }

  /**
   * Whether `caller` may attribute a manual entry to someone else on this
   * Project, and through which reach: a direct `manager`-tier
   * ProjectMembership reaches the members of the Project (`project` — see
   * `isOnProjectForItsManager`); an org admin/manager reaches whoever they
   * can see (`team` — see `canSeeMembership`). Someone can hold both — an
   * admin who also manages a Project — and keeps both: a project role only
   * ever *adds* access (see ProjectRoleGuard). Team-derived project access
   * carries no role tier of its own, so it doesn't unlock this — only a
   * direct ProjectMembership does.
   */
  private async assertCanLogTimeForOthers(
    caller: Membership,
    projectId: string | null,
  ): Promise<{ project: boolean; team: boolean }> {
    const callerProjectMembership =
      projectId === null
        ? null
        : await this.projectMemberships.findOne({
            where: { projectId, membershipId: caller.id },
          });
    const reach = {
      project: callerProjectMembership?.role === ProjectMembershipRole.MANAGER,
      team: ORG_WIDE_ROLES.includes(caller.role),
    };
    if (reach.project || reach.team) return reach;

    throw new ForbiddenException(
      'Only a project manager, or an org admin/manager, can log time for someone else.',
    );
  }

  /**
   * Whether a project manager may put hours on `target`'s timesheet: they
   * have to be *on* the Project, directly in a time-tracking role or through
   * a Team, and not an org admin or manager.
   *
   * `assertProjectAccess` alone isn't enough here, because it lets any org
   * admin/manager track on any Project. Through that, a plain member who
   * manages one Project could add hours to an admin's timesheet, even an
   * admin with no connection to the Project at all. Running a Project is
   * authority over the people on it, never over the people who run the
   * Organisation — the same rule that keeps them out of a manager's view.
   */
  private async isOnProjectForItsManager(
    target: Membership,
    projectId: string,
  ): Promise<boolean> {
    if (ORG_WIDE_ROLES.includes(target.role)) return false;
    const projectMembership = await this.projectMemberships.findOne({
      where: { projectId, membershipId: target.id },
    });
    // Same two routes as `assertProjectAccess`: a viewer row doesn't track,
    // but a Team on the Project still can.
    if (projectMembership && isTimeTrackingRole(projectMembership.role)) {
      return true;
    }
    return hasTeamProjectAccess(this.projectTeams, projectId, target.id);
  }

  /**
   * Whose timesheet this caller may read, and so — with `canModifyTime` —
   * whose they may write. The same `canViewMembership` every other read uses.
   */
  private async canSeeMembership(
    caller: Membership,
    organisationId: string,
    targetMembershipId: string,
  ): Promise<boolean> {
    if (targetMembershipId === caller.id) return true;

    const target = await this.memberships.findOne({
      where: { id: targetMembershipId, organisationId },
      relations: { teamMemberships: true },
    });
    return !!target && canViewMembership(caller, target);
  }

  private async getActiveMembership(
    organisationId: string,
    userId: string,
  ): Promise<Membership> {
    const membership = await this.memberships.findOne({
      where: { userId, organisationId, status: MembershipStatus.ACTIVE },
      // Loaded eagerly because `canSeeMembership` needs the caller's teams
      // on every timesheet read, and TypeORM won't populate them otherwise.
      relations: { teamMemberships: true },
    });
    if (!membership) {
      throw new ForbiddenException(
        'You do not have the required role for this organisation.',
      );
    }
    return membership;
  }

  /**
   * Org admin/manager can always track time on any Project, same as they
   * can always manage one — otherwise the caller needs their own
   * ProjectMembership (directly, or via a Team assigned to the project —
   * see ProjectTeam), which is what actually grants "permission to log
   * time against a specific Project" (see CONTEXT.md's Project membership
   * entry).
   */
  private async assertProjectAccess(
    membership: Membership,
    projectId: string,
  ): Promise<void> {
    if (ORG_WIDE_ROLES.includes(membership.role)) {
      return;
    }

    const projectMembership = await this.projectMemberships.findOne({
      where: { projectId, membershipId: membership.id },
    });
    if (projectMembership && isTimeTrackingRole(projectMembership.role)) {
      return;
    }

    if (
      await hasTeamProjectAccess(this.projectTeams, projectId, membership.id)
    ) {
      return;
    }

    throw new ForbiddenException(
      projectMembership
        ? 'Project viewers can see this project but can’t log time on it.'
        : 'You do not have the required role for this project.',
    );
  }

  /**
   * The one place client-supplied timestamps get checked — used by manual
   * create, edit, and a backdated stop alike, so the rule (end after
   * start, never in the future) can't drift between the three call sites.
   */
  /**
   * A reported start can't be in the future (a skewed clock) or overlap the
   * entry this Device last ended — in either case it is moved to the nearest
   * valid instant rather than rejected, since the device has no way to
   * redo it and the person did press start.
   */
  /**
   * The entry to reopen when a Device reports a stop and nothing is
   * running — `null` when there is nothing it may properly extend.
   *
   * A Device that loses its connection stops heartbeating, and after
   * `ABANDONED_TIMER_GRACE_MS` the sweeper ends its entry at the last
   * heartbeat. That is the right call for a machine that died, and the
   * wrong one for a machine that simply went offline and kept working:
   * every offline stretch past the grace period would be truncated to its
   * first half hour, and the real stop would arrive to find no entry and
   * be reported to the person as time that could not be saved.
   *
   * So the sweeper's guess yields to the Device's account, under
   * conditions that make it safe:
   *  - only an entry the sweeper itself closed (`closedAsAbandoned`),
   *    never one a person stopped;
   *  - only this Device's own latest entry, so extending it can never run
   *    over an entry started after it;
   *  - only within the window a Device may backdate at all, so this cannot
   *    resurrect something from months ago.
   *
   * Backwards as well as forwards: the heartbeat outlives the stop it could
   * not send, so the Device's time is routinely a minute before the guess.
   */
  private async abandonedEntryToExtend(
    membershipId: string,
    deviceId: string | null,
    endedAt: Date,
  ): Promise<TimeEntry | null> {
    // The web has no offline queue to reconcile, so a late stop never
    // extends its cut. A tab that went quiet may still have been in use,
    // though: the person is asked instead (`cutWhileAway`, ADR-0028's
    // "The web").
    if (deviceId === null) return null;

    const abandoned = await this.timeEntries.findOne({
      where: {
        membershipId,
        deviceId: Equal(deviceId),
        closedAsAbandoned: true,
      },
      order: { startedAt: 'DESC' },
    });
    if (!abandoned?.endedAt) return null;
    if (Date.now() - abandoned.endedAt.getTime() > MAX_DEVICE_BACKDATE_MS) {
      return null;
    }

    // Anything this Device started after it. Usually nothing — the agent
    // replays its queue before it starts anything — but the crash prompt's
    // "I was still working" answer deliberately starts a fresh entry, and a
    // queued stop arriving afterwards would otherwise find the newest entry
    // not abandoned, give up, and 404. The hours are real and were being
    // reported to the person as lost.
    const next = await this.timeEntries.findOne({
      where: {
        membershipId,
        deviceId: Equal(deviceId),
        startedAt: MoreThan(abandoned.startedAt),
      },
      order: { startedAt: 'ASC' },
    });
    // Touching endpoints are fine — that is what `switch` produces — but a
    // genuine overlap is not, so the sweeper's guess stands and the person
    // is told rather than having two entries claim the same minutes.
    if (next && endedAt.getTime() > next.startedAt.getTime()) return null;

    return abandoned;
  }

  /**
   * The entry a Device names as the one it means to stop, and whether that
   * stop has already happened.
   *
   * By replay time the server may have closed that entry itself, at the last
   * heartbeat or at a day boundary. Both are guesses and yield to the
   * Device; an entry somebody really stopped is `settled` and answered
   * rather than refused. `null` when the entry is not this Device's to end,
   * which falls back to the pre-`entryId` behaviour.
   */
  private async entryToCorrect(
    organisationId: string,
    membershipId: string,
    deviceId: string | null,
    entryId: string,
  ): Promise<{ entry: TimeEntry; settled: boolean } | null> {
    const entry = await this.timeEntries.findOne({
      where: {
        id: Equal(entryId),
        organisationId,
        membershipId,
        deviceId: deviceId === null ? IsNull() : Equal(deviceId),
      },
    });
    if (!entry) return null;
    if (entry.endedAt === null) return { entry, settled: false };
    const correctable =
      entry.closedAsAbandoned &&
      Date.now() - entry.endedAt.getTime() <= MAX_DEVICE_BACKDATE_MS;
    return { entry, settled: !correctable };
  }

  /**
   * Where a Device's stop lands once the server has carried its entry across
   * day boundaries in its absence, and which rows that stop leaves
   * describing nothing.
   *
   * Splits before the stop are right and stay; the row holding the stop is
   * the one that ends; everything after it is time nobody worked, and the
   * last of it is still open, so leaving it refuses the next start with "a
   * timer is already running on this device".
   *
   * Each invented row begins exactly where the last ended — the split's
   * signature. Anything a person stopped is theirs, and the walk stops.
   */
  private async provisionalChain(
    membershipId: string,
    deviceId: string | null,
    entry: TimeEntry,
    from: Date,
  ): Promise<{ target: TimeEntry; invented: TimeEntry[] }> {
    if (deviceId === null || !entry.endedAt) {
      return { target: entry, invented: [] };
    }

    let target = entry;
    const invented: TimeEntry[] = [];
    // Two rows sharing a startedAt must not be walked for ever.
    const seen = new Set<string>([entry.id]);
    let boundary: Date | null = entry.endedAt;

    while (boundary) {
      const next: TimeEntry | null = await this.timeEntries.findOne({
        where: {
          membershipId,
          deviceId: Equal(deviceId),
          startedAt: Equal(boundary),
        },
      });
      if (!next || seen.has(next.id)) break;
      // Somebody really ended this one, so it is not the server's to undo.
      if (next.endedAt !== null && !next.closedAsAbandoned) break;
      seen.add(next.id);

      if (next.startedAt.getTime() <= from.getTime()) {
        target = next;
      } else {
        invented.push(next);
      }
      boundary = next.endedAt;
    }

    return { target, invented };
  }

  /** Removes rows a corrected stop left describing time nobody worked. */
  private async dropInvented(invented: TimeEntry[], from: Date): Promise<void> {
    for (const entry of invented) {
      await this.dataSource.transaction(async (manager) => {
        await this.auditLogService.record(manager, {
          action: 'time_entry.invented_span_removed',
          organisationId: entry.organisationId,
          metadata: {
            timeEntryId: entry.id,
            deviceId: entry.deviceId,
            startedAt: entry.startedAt.toISOString(),
            correctedTo: from.toISOString(),
          },
        });
        await manager.delete(TimeEntry, { id: entry.id });
      });
      this.logger.log(
        `[offline] entry=${entry.id} removed — its device reported stopping ` +
          `at ${from.toISOString()}, before this span was carried past midnight`,
      );
    }
  }

  /**
   * The entry a previous attempt at this operation already wrote, if any.
   * `undefined` for an agent too old to send an id — which simply gets the
   * old at-least-once behaviour rather than an error.
   */
  private async entryForOperation(
    column: 'startOperationId' | 'stopOperationId',
    operationId?: string,
  ): Promise<TimeEntry | null> {
    if (!operationId) return null;
    return await this.timeEntries.findOne({
      where: { [column]: Equal(operationId) },
    });
  }

  /**
   * Saves, and treats a unique violation on the operation id as the replay
   * it is: two attempts racing each other both pass `entryForOperation`'s
   * check, and the database is the only thing that can settle which one
   * wrote. The loser returns the winner's row rather than an error — the
   * agent asked for this operation to have happened once, and it has.
   */
  private async saveOrReturnReplay(
    entry: TimeEntry,
    column: 'startOperationId' | 'stopOperationId',
    operationId?: string,
  ): Promise<TimeEntry> {
    try {
      return await this.timeEntries.save(entry);
    } catch (error) {
      if (!operationId || !isUniqueViolation(error)) throw error;
      const winner = await this.entryForOperation(column, operationId);
      if (!winner) throw error;
      return winner;
    }
  }

  /**
   * `lateMs` in whole seconds when it is past this organisation's
   * threshold (see `LATE_REPORT_FLOOR_MS`), else null. The organisation is
   * read only for lateness past the floor, so most calls skip the lookup.
   */
  private async lateReportSeconds(
    organisationId: string,
    lateMs: number,
  ): Promise<number | null> {
    if (lateMs <= LATE_REPORT_FLOOR_MS) return null;
    const organisation = await this.organisations.findOne({
      where: { id: organisationId },
    });
    const settings = (organisation?.settings ?? {}) as {
      idleThresholdMinutes?: number;
    };
    const idleMs =
      (settings.idleThresholdMinutes ?? DEFAULT_IDLE_POLICY.thresholdMinutes) *
      60_000;
    return lateMs > Math.max(LATE_REPORT_FLOOR_MS, idleMs)
      ? Math.round(lateMs / 1000)
      : null;
  }

  private async resolveStartedAt(
    membershipId: string,
    deviceId: string | null,
    requested?: Date,
  ): Promise<Date> {
    const now = new Date();
    if (!requested) return now;
    if (
      deviceId !== null &&
      now.getTime() - requested.getTime() > MAX_DEVICE_BACKDATE_MS
    ) {
      throw new BadRequestException(
        'This start is more than 30 days old and can no longer be recorded automatically. Add the time by hand from your timesheet.',
      );
    }
    let startedAt = requested.getTime() > now.getTime() ? now : requested;
    const last = await this.timeEntries.findOne({
      where: {
        membershipId,
        deviceId: deviceId === null ? IsNull() : Equal(deviceId),
        endedAt: Not(IsNull()),
      },
      order: { endedAt: 'DESC' },
    });
    if (last?.endedAt && last.endedAt.getTime() > startedAt.getTime()) {
      startedAt = last.endedAt;
    }
    return startedAt;
  }

  /**
   * The kept stretch as it sits inside the entry actually recorded, which
   * is not always what the agent reported: `resolveStartedAt` can move a
   * start forward, and whatever it moved past is no longer inside the
   * entry, so the same amount comes off the front. Capped at the recorded
   * span so no agent can call an entry more idle than it is long. `null`
   * is "none was folded in", as distinct from zero seconds of it.
   */
  private resolveKeptIdleSeconds(
    reported: number | undefined,
    requestedStartedAt: Date | undefined,
    startedAt: Date,
  ): number | null {
    if (reported === undefined || reported <= 0) return null;

    const clampedAwaySeconds = requestedStartedAt
      ? Math.max(
          0,
          Math.round(
            (startedAt.getTime() - requestedStartedAt.getTime()) / 1000,
          ),
        )
      : 0;
    const spanSeconds = Math.max(
      0,
      Math.round((Date.now() - startedAt.getTime()) / 1000),
    );
    const inside = Math.min(reported - clampedAwaySeconds, spanSeconds);
    return inside > 0 ? inside : null;
  }

  private assertValidRange(startedAt: Date, endedAt: Date): void {
    if (endedAt.getTime() <= startedAt.getTime()) {
      throw new ConflictException('End time must be after the start time.');
    }
    if (endedAt.getTime() > Date.now()) {
      throw new ConflictException('End time cannot be in the future.');
    }
  }

  /**
   * Closes whatever open pause span exists for a Time entry, if any — used
   * by both `stop` and `switchTo` so ending an entry never leaves a
   * dangling open span behind. A no-op when the entry isn't paused. Takes
   * an explicit repository (rather than always `this.timeEntryPauses`) so
   * `switchTo` can pass a transaction-scoped one and keep the close in the
   * same transaction as the entry's own stop.
   */
  private async closeOpenPause(
    repo: Repository<TimeEntryPause>,
    timeEntryId: string,
    at: Date,
  ): Promise<void> {
    const openPause = await repo.findOne({
      where: { timeEntryId, resumedAt: IsNull() },
    });
    if (!openPause) {
      return;
    }
    // Never before the pause began. A backdated stop — an idle discard ends
    // the entry at the instant idle started — can carry an `at` earlier than
    // a pause opened afterwards, and a span that resumes before it starts
    // counts as negative paused time, inflating the duration.
    openPause.resumedAt =
      at.getTime() < openPause.pausedAt.getTime() ? openPause.pausedAt : at;
    await repo.save(openPause);
  }

  /**
   * Batches pause-span lookups for a set of Time entries into one query
   * (used by `list`) rather than one query per row — the single-entry call
   * sites (`toSummary`) go through this too, just with a one-element array,
   * so there's only one place that turns pause rows into a `PauseState`.
   */
  private async getPauseStatesFor(
    timeEntryIds: string[],
  ): Promise<Map<string, PauseState>> {
    if (timeEntryIds.length === 0) {
      return new Map();
    }

    const pauses = await this.timeEntryPauses.find({
      where: { timeEntryId: In(timeEntryIds) },
    });

    const byEntry = new Map<string, TimeEntryPause[]>();
    for (const pause of pauses) {
      const forEntry = byEntry.get(pause.timeEntryId) ?? [];
      forEntry.push(pause);
      byEntry.set(pause.timeEntryId, forEntry);
    }

    const states = new Map<string, PauseState>();
    for (const [timeEntryId, spans] of byEntry) {
      const open = spans.find((span) => span.resumedAt === null);
      // Clamped: a span that resumes before it was paused would otherwise
      // subtract from paused time and inflate the entry's duration. See
      // `time-entry-active-seconds.util.ts` for how such rows came about.
      const closedSeconds = spans
        .filter((span) => span.resumedAt !== null)
        .reduce(
          (total, span) =>
            total +
            Math.max(
              0,
              (span.resumedAt!.getTime() - span.pausedAt.getTime()) / 1000,
            ),
          0,
        );
      states.set(timeEntryId, {
        pausedAt: open?.pausedAt ?? null,
        pausedSeconds: Math.round(closedSeconds),
        spans: [...spans]
          .sort((a, b) => a.pausedAt.getTime() - b.pausedAt.getTime())
          .map((span) => ({
            pausedAt: span.pausedAt,
            resumedAt: span.resumedAt,
          })),
      });
    }
    return states;
  }

  private async toSummary(entry: TimeEntry): Promise<TimeEntrySummary> {
    const pauseState =
      (await this.getPauseStatesFor([entry.id])).get(entry.id) ??
      NO_PAUSE_STATE;
    return {
      id: entry.id,
      membershipId: entry.membershipId,
      projectId: entry.projectId,
      taskId: entry.taskId,
      startedAt: entry.startedAt,
      endedAt: entry.endedAt,
      source: entry.source,
      deviceId: entry.deviceId,
      pausedAt: pauseState.pausedAt,
      pausedSeconds: pauseState.pausedSeconds,
    };
  }

  private toListItem(
    entry: TimeEntry,
    viewerMembership: Membership,
    pauseState: PauseState,
    canModifyTime: boolean,
    activity: EntryActivity | undefined,
    activityRecorded: boolean,
  ): TimeEntryListItem {
    // To now while still running, less paused and kept-idle time: the
    // sampler runs for neither, so neither is missing coverage.
    const endMs = entry.endedAt?.getTime() ?? Date.now();
    const measurableSeconds = Math.max(
      0,
      Math.round((endMs - entry.startedAt.getTime()) / 1000) -
        pauseState.pausedSeconds -
        (entry.idleSeconds ?? 0),
    );
    return {
      id: entry.id,
      membershipId: entry.membershipId,
      projectId: entry.projectId,
      taskId: entry.taskId,
      startedAt: entry.startedAt,
      endedAt: entry.endedAt,
      source: entry.source,
      deviceId: entry.deviceId,
      pausedAt: pauseState.pausedAt,
      pausedSeconds: pauseState.pausedSeconds,
      projectName: entry.project?.name ?? null,
      projectColour: entry.project?.colour ?? null,
      taskName: entry.task?.name ?? null,
      memberName: entry.membership?.user?.name ?? null,
      memberEmail: entry.membership?.user?.email ?? null,
      type: entry.type,
      activePercentage: activity?.percentage ?? null,
      activityCoveredSeconds: activity ? activity.coveredSeconds : null,
      activityMeasurableSeconds: activity ? measurableSeconds : null,
      inputCounts: activity?.inputCounts ?? null,
      activityRecorded,
      idleSeconds: entry.idleSeconds ?? null,
      reportedLateSeconds: entry.reportedLateSeconds ?? null,
      stopReason: summaryStopReason(entry),
      durationSeconds: entry.endedAt
        ? Math.round(
            (entry.endedAt.getTime() - entry.startedAt.getTime()) / 1000,
          ) - pauseState.pausedSeconds
        : null,
      canEdit: canModifyTime,
      canDelete: this.canDeleteEntry(viewerMembership, entry.membershipId),
      pauses: pauseState.spans,
      startLocation: readLocation(entry, 'start'),
      stopLocation: readLocation(entry, 'stop'),
    };
  }

  /** Whether this person may add or rewrite hours at all. An admin always
   * may; for everyone else it's the Modify time setting. *Whose* hours is
   * `canSeeMembership`. */
  private async canModifyTime(
    membership: Membership,
    organisationId: string,
  ): Promise<boolean> {
    if (membership.role === MembershipRole.ADMIN) return true;
    const effective =
      membership.timesheetModifyTime ??
      (await this.organisationModifyTime(organisationId));
    return effective === 'add_edit';
  }

  /** Modify time, bounded by whose timesheet you can see — the grant never
   * widens that. *Deleting* is wider still; see `canDeleteEntry`. */
  private async canEditEntry(
    viewerMembership: Membership,
    organisationId: string,
    entryMembershipId: string,
  ): Promise<boolean> {
    return (
      (await this.canModifyTime(viewerMembership, organisationId)) &&
      (await this.canSeeMembership(
        viewerMembership,
        organisationId,
        entryMembershipId,
      ))
    );
  }

  /** Checked whenever a timer starts — `start` and `switchTo`. Timers
   * already running when the setting changes are ended by
   * `stopEntriesDisallowedByApps`. */
  private async assertAppAllowed(
    membership: Membership,
    organisationId: string,
    source: TimeEntrySource,
  ): Promise<void> {
    // Typed, not tracked by a timer app.
    if (source === TimeEntrySource.MANUAL) return;

    const allowed =
      membership.allowedApps ??
      (await this.organisationAllowedApps(organisationId));
    if (isTimerSourceAllowed(source, allowed)) return;

    throw new ForbiddenException(
      allowed === 'desktop_only'
        ? 'Your organisation only allows time tracked from the desktop app.'
        : 'Your organisation only allows time tracked from the mobile app.',
    );
  }

  /**
   * Ends every running entry whose client Allowed apps no longer permits,
   * so a change takes effect at once rather than at the next `start`. The
   * hours already tracked are kept. Pass `membershipId` when one person's
   * override changed; omit it when the organisation default did.
   */
  async stopEntriesDisallowedByApps(
    organisationId: string,
    membershipId?: string,
  ): Promise<number> {
    const running = await this.timeEntries.find({
      where: {
        organisationId,
        endedAt: IsNull(),
        ...(membershipId ? { membershipId } : {}),
      },
      relations: { membership: true },
    });
    if (running.length === 0) return 0;

    const orgDefault = await this.organisationAllowedApps(organisationId);
    const disallowed = running.filter(
      (entry) =>
        !isTimerSourceAllowed(
          entry.source,
          entry.membership?.allowedApps ?? orgDefault,
        ),
    );
    if (disallowed.length === 0) return 0;

    const now = new Date();
    const ids = disallowed.map((entry) => entry.id);
    await this.dataSource.transaction(async (manager) => {
      // Pauses first, as suspending an Organisation does: an entry must
      // never end with one of its pauses still open.
      await manager.update(
        TimeEntryPause,
        { timeEntryId: In(ids), resumedAt: IsNull() },
        { resumedAt: now },
      );
      await manager.update(
        TimeEntry,
        { id: In(ids) },
        { endedAt: now, stopReason: 'app_not_allowed' },
      );
      await this.auditLogService.record(manager, {
        action: 'time_entry.stopped_by_allowed_apps',
        organisationId,
        metadata: { timeEntryIds: ids },
      });
    });
    return disallowed.length;
  }

  private async organisationAllowedApps(
    organisationId: string,
  ): Promise<AllowedApps> {
    const organisation = await this.organisations.findOne({
      where: { id: organisationId },
    });
    const settings = organisation?.settings as
      { allowedApps?: AllowedApps } | undefined;
    return settings?.allowedApps ?? DEFAULT_ALLOWED_APPS;
  }

  /** The organisation's Require reason setting, held at the API so no
   * client can skip it; a batch delete sends its one reason with each. */
  private async assertReasonGiven(
    organisationId: string,
    reason: string | undefined,
  ): Promise<void> {
    if (reason?.trim()) return;
    const organisation = await this.organisations.findOne({
      where: { id: organisationId },
    });
    const settings = organisation?.settings as
      { timesheetRequireReason?: boolean } | undefined;
    if (settings?.timesheetRequireReason ?? DEFAULT_TIMESHEET_REQUIRE_REASON) {
      throw new BadRequestException('Give a reason for this change.');
    }
  }

  /** Read fresh, like `organisationAllowedApps`. */
  private async organisationModifyTime(
    organisationId: string,
  ): Promise<TimesheetModifyTime> {
    const organisation = await this.organisations.findOne({
      where: { id: organisationId },
    });
    const settings = organisation?.settings as
      { timesheetModifyTime?: TimesheetModifyTime } | undefined;
    return settings?.timesheetModifyTime ?? DEFAULT_TIMESHEET_MODIFY_TIME;
  }

  /**
   * Wider than editing: a mistimed timer is yours to withdraw, and the
   * `time_entry.deleted` audit row keeps the act on record. Admins may
   * delete anyone's.
   *
   * Non-admins are still held to their own entries — a member can only
   * *list* their own timesheet, but that's a read rule, and without this
   * the endpoint would accept any id from anyone.
   */
  private canDeleteEntry(
    viewerMembership: Membership,
    entryMembershipId: string,
  ): boolean {
    return (
      viewerMembership.role === MembershipRole.ADMIN ||
      entryMembershipId === viewerMembership.id
    );
  }
}

/**
 * Why an entry ended, as the timesheet shows it. The sweeper's close is
 * derived rather than stored: `closedAsAbandoned` already records it, and
 * a stop the Device sends later replaces both. A web timer has no Device:
 * what went quiet was its page.
 */
function summaryStopReason(entry: TimeEntry): StopReason | null {
  const stored = cleanStopReason(entry.stopReason);
  if (stored) return stored;
  if (!entry.closedAsAbandoned || !entry.endedAt) return null;
  return entry.deviceId === null ? 'page_no_contact' : 'no_contact';
}
