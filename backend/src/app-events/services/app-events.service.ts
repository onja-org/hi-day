import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Between, In, Repository } from 'typeorm';
import {
  activityDayIn,
  type ActivityDay,
} from '../../common/activity-day.util';
import {
  APP_EVENT_SAMPLE_SECONDS,
  expandAppEventSamples,
  runLookbackStart,
} from '../../common/app-event-samples.util';
import { canViewMembership } from '../../common/membership-visibility.util';
import { findEntryCovering } from '../../common/time-entry-coverage.util';
import { AppEvent } from '../../database/entities/app-event.entity';
import { Membership } from '../../database/entities/membership.entity';
import { MembershipStatus } from '../../database/entities/membership-status.enum';
import { OrganisationsService } from '../../organisations/services/organisations.service';
import { TimeEntriesService } from '../../time-entries/services/time-entries.service';
import { AppEventItemDto } from '../dto/app-event-item.dto';

const MS_PER_HOUR = 60 * 60 * 1000;

/**
 * Every sample is treated as representing this many seconds of foreground
 * time — an approximation (not a measured duration), matching the desktop
 * agent's own default sampling interval
 * (desktop/src/main/window-sampler.ts's DEFAULT_WINDOW_SAMPLE_INTERVAL_MS).
 * Good enough for a first cut per docs/adr/0010-...; a gap-based
 * calculation (time between consecutive samples) would be more precise if
 * the interval ever becomes configurable per-org.
 *
 * Kept as an alias of APP_EVENT_SAMPLE_SECONDS, which is what a row's
 * `sampleCount` is measured in (see common/app-event-samples.util.ts).
 */
export const SAMPLE_INTERVAL_SECONDS = APP_EVENT_SAMPLE_SECONDS;

export interface AppHourBucketItem {
  /** The project whose TimeEntry covered these samples — null means no
   * timer was running (the common case: the desktop agent samples
   * continuously, a TimeEntry only exists while a timer runs). */
  projectId: string | null;
  appName: string;
  secondsSpent: number;
  /**
   * A "session" is a maximal run of consecutive samples of this app in
   * `sampledAt` order, ending the moment a *different* app becomes the
   * foreground sample — not a time-gap threshold (a gap threshold would
   * over-count sessions from ordinary dropped sampling ticks). A session's
   * duration is split across whichever hour(s)/project(s) its samples
   * actually fall in (so subtotals sum to the day total); its count is
   * attributed once, to the hour/project bucket of its *first* sample.
   */
  sessionCount: number;
}

export interface AppHourBucket {
  /** ISO instant for the start of this hour. */
  hourStart: string;
  items: AppHourBucketItem[];
}

export interface AppActivityDay {
  date: string;
  totalSecondsSpent: number;
  /** Only hours with at least one (post-filter) sample — a tracked day
   * rarely fills 24 contiguous hours, so empty hour headers are omitted. */
  buckets: AppHourBucket[];
}

interface AppActivityFilter {
  /** undefined = every project; a string = that project only. Samples no
   * TimeEntry covers are never returned regardless. */
  projectId?: string;
}

@Injectable()
export class AppEventsService {
  constructor(
    @InjectRepository(AppEvent)
    private readonly appEvents: Repository<AppEvent>,
    @InjectRepository(Membership)
    private readonly memberships: Repository<Membership>,
    private readonly timeEntriesService: TimeEntriesService,
    private readonly organisationsService: OrganisationsService,
  ) {}

  /**
   * Authorization (is the caller a logged-in device) is enforced upstream
   * by DeviceSessionGuard — reaching this method already implies a valid
   * device session for this organisation.
   */
  async recordBatch(
    organisationId: string,
    userId: string,
    deviceId: string,
    events: AppEventItemDto[],
  ): Promise<void> {
    const membership = await this.getActiveMembership(organisationId, userId);

    // Dropped silently rather than rejected: an agent that ignored the
    // setting has nothing to fix by retrying.
    const captureSettings = await this.organisationsService.getCaptureSettings(
      organisationId,
      userId,
    );
    if (captureSettings.appUrlTracking === 'off') {
      return;
    }
    const keepTitles = captureSettings.windowTrackingEnabled;

    // A batch sent again after its answer was lost (an agent's queue is
    // at-least-once) would otherwise count those samples twice. A device
    // samples one instant once, so its own sampledAt is the key.
    const already = await this.appEvents.find({
      where: {
        organisationId,
        membershipId: membership.id,
        deviceId,
        sampledAt: In(events.map((event) => new Date(event.sampledAt))),
      },
      select: { sampledAt: true },
    });
    const sent = new Set(already.map((row) => row.sampledAt.getTime()));
    const fresh = events.filter(
      (event) => !sent.has(new Date(event.sampledAt).getTime()),
    );
    if (fresh.length === 0) {
      return;
    }

    const rows = fresh.map((event) =>
      this.appEvents.create({
        organisationId,
        membershipId: membership.id,
        deviceId,
        appName: event.appName,
        title: keepTitles ? (event.title ?? null) : null,
        titleUnavailableReason: event.titleUnavailableReason ?? null,
        sampledAt: new Date(event.sampledAt),
        // An older agent omits it: one event per sample, a run of one.
        sampleCount: event.sampleCount ?? 1,
      }),
    );

    await this.appEvents.save(rows);
  }

  async getMyDay(
    organisationId: string,
    userId: string,
    date: string | undefined,
    filter: AppActivityFilter = {},
  ): Promise<AppActivityDay> {
    // A member blocked from seeing their own activity gets an empty day,
    // indistinguishable from "nothing tracked" — not a 403, which would
    // reveal the data exists (see OrganisationsService.mayViewOwnActivity).
    if (
      !(await this.organisationsService.mayViewOwnActivity(
        organisationId,
        userId,
      ))
    ) {
      return {
        date: (await this.resolveDay(organisationId, date)).date,
        totalSecondsSpent: 0,
        buckets: [],
      };
    }
    const membership = await this.getActiveMembership(organisationId, userId);
    return this.buildDayForMembershipId(
      organisationId,
      membership.id,
      await this.resolveDay(organisationId, date),
      filter,
    );
  }

  /**
   * Visible to: the member themselves, an admin (anyone), or a manager for
   * their own team — peers never see each other's app activity. See
   * canViewMembership for the shared rule (same as Activities/TimeEntries).
   */
  async getDayForMembership(
    organisationId: string,
    callerUserId: string,
    targetMembershipId: string,
    date: string | undefined,
    filter: AppActivityFilter = {},
  ): Promise<AppActivityDay> {
    const [caller, target] = await Promise.all([
      this.memberships.findOne({
        where: {
          userId: callerUserId,
          organisationId,
          status: MembershipStatus.ACTIVE,
        },
        relations: { teamMemberships: true },
      }),
      this.memberships.findOne({
        where: { id: targetMembershipId, organisationId },
        relations: { teamMemberships: true },
      }),
    ]);

    if (!caller || !target) {
      throw new NotFoundException('Membership not found.');
    }

    if (!canViewMembership(caller, target)) {
      throw new ForbiddenException(
        "You cannot view this member's app activity.",
      );
    }

    return this.buildDayForMembershipId(
      organisationId,
      target.id,
      await this.resolveDay(organisationId, date),
      filter,
    );
  }

  private async buildDayForMembershipId(
    organisationId: string,
    membershipId: string,
    { date, start, end }: ActivityDay,
    filter: AppActivityFilter,
  ): Promise<AppActivityDay> {
    const [runs, coveringEntries] = await Promise.all([
      this.appEvents.find({
        where: {
          organisationId,
          membershipId,
          // Looks back far enough to catch a run that began before the
          // day and reaches into it; expansion below trims it to the day.
          sampledAt: Between(runLookbackStart(start), end),
        },
        order: { sampledAt: 'ASC' },
      }),
      this.timeEntriesService.listCoveringWindow(
        organisationId,
        membershipId,
        start,
        end,
      ),
    ]);

    // One entry per sample, so a merged run is bucketed, attributed and
    // session-counted exactly as the same samples sent one by one would be.
    const rows = expandAppEventSamples(runs, { start, end });

    // Keyed by `${hourStart}|${projectId ?? 'untracked'}|${appName}` — one
    // row per (hour, project, app) combination, matching the response's
    // per-bucket `items` shape.
    const cells = new Map<string, AppHourBucketItem & { hourStart: string }>();
    let previousAppName: string | null = null;

    for (const row of rows) {
      const covering = findEntryCovering(coveringEntries, row.sampledAt);
      // Samples no Time entry covers are hidden, not deleted: the capture
      // happened, but without an entry behind it there is nothing to
      // attribute it to. Shorten an entry and its samples drop out of view;
      // put the time back and they return, because coverage is recomputed on
      // every read. Covered is not the same as having a Project: an entry
      // from an Organisation without Projects covers its samples all the same.
      if (covering === undefined) {
        // Reset the session run too — the covered samples either side of a
        // hidden stretch aren't one continuous session.
        previousAppName = null;
        continue;
      }
      const projectId = covering.projectId;
      const hourStart = new Date(
        Math.floor(row.sampledAt.getTime() / MS_PER_HOUR) * MS_PER_HOUR,
      ).toISOString();
      const key = `${hourStart}|${projectId ?? 'untracked'}|${row.appName}`;

      let cell = cells.get(key);
      if (!cell) {
        cell = {
          hourStart,
          projectId,
          appName: row.appName,
          secondsSpent: 0,
          sessionCount: 0,
        };
        cells.set(key, cell);
      }
      cell.secondsSpent += SAMPLE_INTERVAL_SECONDS;

      const isNewSession = row.appName !== previousAppName;
      if (isNewSession) {
        cell.sessionCount += 1;
      }
      previousAppName = row.appName;
    }

    const matchesFilter = (projectId: string | null): boolean => {
      if (filter.projectId === undefined) return true;
      return filter.projectId === projectId;
    };

    const bucketsByHour = new Map<string, AppHourBucketItem[]>();
    let totalSecondsSpent = 0;
    for (const cell of cells.values()) {
      if (!matchesFilter(cell.projectId)) continue;
      totalSecondsSpent += cell.secondsSpent;
      const { hourStart, ...item } = cell;
      const items = bucketsByHour.get(hourStart) ?? [];
      items.push(item);
      bucketsByHour.set(hourStart, items);
    }

    const buckets = Array.from(bucketsByHour.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([hourStart, items]) => ({
        hourStart,
        items: items.sort((a, b) => b.secondsSpent - a.secondsSpent),
      }));

    return { date, totalSecondsSpent, buckets };
  }

  /** The caller's `?date=`, or today, on the organisation's calendar. */
  private async resolveDay(
    organisationId: string,
    date?: string,
  ): Promise<ActivityDay> {
    const { timezone } =
      await this.organisationsService.getWeekCalendar(organisationId);
    return activityDayIn(date, timezone);
  }

  private async getActiveMembership(
    organisationId: string,
    userId: string,
  ): Promise<Membership> {
    const membership = await this.memberships.findOne({
      where: { userId, organisationId, status: MembershipStatus.ACTIVE },
    });
    if (!membership) {
      throw new ForbiddenException(
        'You do not have the required role for this organisation.',
      );
    }
    return membership;
  }
}
