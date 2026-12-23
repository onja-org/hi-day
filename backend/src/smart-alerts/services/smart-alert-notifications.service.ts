import {
  Injectable,
  NotFoundException,
  ForbiddenException,
} from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, IsNull, Repository } from 'typeorm';
import { MembershipStatus } from '../../database/entities/membership-status.enum';
import { Membership } from '../../database/entities/membership.entity';
import { Organisation } from '../../database/entities/organisation.entity';
import { SmartAlertFlag } from '../../database/entities/smart-alert-flag.entity';
import { SmartAlertNotificationFlag } from '../../database/entities/smart-alert-notification-flag.entity';
import { SmartAlertNotification } from '../../database/entities/smart-alert-notification.entity';
import { flagActivityPath, timesheetPath } from '../flag-activity-path.util';
import type { CheckPeriod, SmartAlertKind } from '../hours-check.util';
import type { NonWorkFlagDetails } from '../non-work-check.util';

/** How many people each alert caught. */
export type AlertCounts = Record<SmartAlertKind, number>;

export interface NotificationSummary {
  id: string;
  /** The day just ended it reports on, YYYY-MM-DD. */
  dayKey: string;
  /** Last week's first day, on a week-start morning; otherwise `null`. */
  weekStartKey: string | null;
  people: number;
  counts: AlertCounts;
  readAt: string | null;
  createdAt: string;
}

export interface NotificationList {
  unreadCount: number;
  items: NotificationSummary[];
}

export interface NotificationLine {
  /** The flag behind it, for marking it read or deleting it. */
  flagId: string;
  /** When the reader opened or marked it read; `null` while unread. */
  viewedAt: string | null;
  alert: SmartAlertKind;
  period: CheckPeriod;
  /** First day of the day or week flagged, YYYY-MM-DD. */
  periodStart: string;
  name: string;
  /** The teams they're on, A–Z; empty when none. */
  teamNames: string[];
  /** Hours alerts; `null` for non-work. */
  workedSeconds: number | null;
  expectedSeconds: number | null;
  /** Non-work alerts; `null` for hours. */
  details: NonWorkFlagDetails | null;
  /** How far off: what the list is sorted by. */
  gapSeconds: number;
  /** In-app link to their activity. */
  path: string;
  /** Their Timesheet for that day, whatever the alert. */
  timesheetPath: string;
}

export interface NotificationDetail extends NotificationSummary {
  lines: NotificationLine[];
}

const MAX_LIST = 50;

/**
 * The notification bell: each admin's and manager's smart alert mornings,
 * newest first. Only ever the caller's own — they're scoped to who the
 * reader could see when the morning's alerts went out.
 */
@Injectable()
export class SmartAlertNotificationsService {
  constructor(
    @InjectRepository(SmartAlertNotification)
    private readonly notifications: Repository<SmartAlertNotification>,
    @InjectRepository(SmartAlertNotificationFlag)
    private readonly notificationFlags: Repository<SmartAlertNotificationFlag>,
    @InjectRepository(SmartAlertFlag)
    private readonly flags: Repository<SmartAlertFlag>,
    @InjectRepository(Membership)
    private readonly memberships: Repository<Membership>,
    @InjectRepository(Organisation)
    private readonly organisations: Repository<Organisation>,
    @InjectDataSource() private readonly dataSource: DataSource,
  ) {}

  /** Records one morning's notification for one reader, returning its id
   * for the email's "View on Hi Day" link. Repeating it is harmless: a
   * reader has at most one per morning, and the existing one is returned. */
  async create(
    organisationId: string,
    membershipId: string,
    dayKey: string,
    flagIds: string[],
  ): Promise<string> {
    return this.dataSource.transaction(async (manager) => {
      const result = await manager
        .createQueryBuilder()
        .insert()
        .into(SmartAlertNotification)
        .values({ organisationId, membershipId, dayKey })
        .orIgnore()
        .returning(['id'])
        .execute();
      const notificationId = (result.raw as { id: string }[])[0]?.id;
      if (!notificationId) {
        const existing = await manager.findOneOrFail(SmartAlertNotification, {
          where: { organisationId, membershipId, dayKey },
          select: { id: true },
        });
        return existing.id;
      }
      if (flagIds.length > 0) {
        await manager.insert(
          SmartAlertNotificationFlag,
          flagIds.map((flagId) => ({ notificationId, flagId })),
        );
      }
      return notificationId;
    });
  }

  /** Who already has this morning's notification, and its id. */
  async notifiedFor(
    organisationId: string,
    dayKey: string,
  ): Promise<Map<string, string>> {
    const rows = await this.notifications.find({
      where: { organisationId, dayKey },
      select: { id: true, membershipId: true },
    });
    return new Map(rows.map((row) => [row.membershipId, row.id]));
  }

  async listOwn(
    organisationId: string,
    userId: string,
    limit: number,
  ): Promise<NotificationList> {
    const membership = await this.ownMembership(organisationId, userId);
    const [rows, unreadCount] = await Promise.all([
      // Unread first, newest day first within each; read ones after.
      this.notifications
        .createQueryBuilder('notification')
        .where('notification.organisationId = :organisationId', {
          organisationId,
        })
        .andWhere('notification.membershipId = :membershipId', {
          membershipId: membership.id,
        })
        .andWhere('notification.clearedAt IS NULL')
        .orderBy('notification.readAt IS NULL', 'DESC')
        .addOrderBy('notification.dayKey', 'DESC')
        .addOrderBy('notification.createdAt', 'DESC')
        .take(Math.min(Math.max(limit, 1), MAX_LIST))
        .getMany(),
      this.notifications.count({
        where: {
          organisationId,
          membershipId: membership.id,
          readAt: IsNull(),
          clearedAt: IsNull(),
        },
      }),
    ]);
    const flagsByNotification = await this.flagsOf(rows.map((row) => row.id));
    return {
      unreadCount,
      items: rows.map((row) =>
        summaryOf(row, flagsByNotification.get(row.id) ?? []),
      ),
    };
  }

  async getOwn(
    organisationId: string,
    userId: string,
    notificationId: string,
  ): Promise<NotificationDetail> {
    const row = await this.ownNotification(
      organisationId,
      userId,
      notificationId,
    );
    const flags = (await this.flagsOf([row.id])).get(row.id) ?? [];
    const links = new Map(
      (
        await this.notificationFlags.find({
          where: { notificationId: row.id },
          select: { flagId: true, viewedAt: true, removedAt: true },
        })
      ).map((link) => [link.flagId, link]),
    );
    const [organisation, people] = await Promise.all([
      this.organisations.findOneOrFail({ where: { id: organisationId } }),
      this.memberships.find({
        where: {
          organisationId,
          id: In([...new Set(flags.map((flag) => flag.membershipId))]),
        },
        relations: { user: true, teamMemberships: { team: true } },
      }),
    ]);
    const byId = new Map(people.map((person) => [person.id, person]));
    return {
      ...summaryOf(row, flags),
      lines: flags
        // People the reader deleted from it stay deleted.
        .filter((flag) => !links.get(flag.id)?.removedAt)
        .map((flag) => {
          const person = byId.get(flag.membershipId);
          const user = person?.user;
          return {
            flagId: flag.id,
            viewedAt: links.get(flag.id)?.viewedAt?.toISOString() ?? null,
            alert: flag.alert,
            period: flag.period,
            periodStart: flag.periodStart,
            name: user?.name ?? user?.email ?? 'Someone',
            teamNames: (person?.teamMemberships ?? [])
              .map((link) => link.team?.name)
              .filter((teamName): teamName is string => Boolean(teamName))
              .sort((a, b) => a.localeCompare(b)),
            workedSeconds: flag.workedSeconds,
            expectedSeconds: flag.expectedSeconds,
            details: flag.details,
            gapSeconds:
              flag.alert === 'non_work'
                ? (flag.details?.nonWorkSeconds ?? 0)
                : Math.abs(
                    (flag.workedSeconds ?? 0) - (flag.expectedSeconds ?? 0),
                  ),
            path: flagActivityPath(organisation.publicId, flag),
            timesheetPath: timesheetPath(
              organisation.publicId,
              flag.membershipId,
              flag.periodStart,
            ),
          };
        }),
    };
  }

  /** Marks some people in the reader's own notification read or unread —
   * by opening them, or by hand. */
  async markLines(
    organisationId: string,
    userId: string,
    notificationId: string,
    flagIds: string[],
    read: boolean,
  ): Promise<void> {
    const row = await this.ownNotification(
      organisationId,
      userId,
      notificationId,
    );
    await this.notificationFlags.update(
      read
        ? { notificationId: row.id, flagId: In(flagIds), viewedAt: IsNull() }
        : { notificationId: row.id, flagId: In(flagIds) },
      { viewedAt: read ? new Date() : null },
    );
  }

  /** Deletes some people from the reader's own notification. Hidden from
   * them only: the alert, and everyone else's copy, stay. */
  async removeLines(
    organisationId: string,
    userId: string,
    notificationId: string,
    flagIds: string[],
  ): Promise<void> {
    const row = await this.ownNotification(
      organisationId,
      userId,
      notificationId,
    );
    await this.notificationFlags.update(
      { notificationId: row.id, flagId: In(flagIds), removedAt: IsNull() },
      { removedAt: new Date() },
    );
  }

  /** Opening it marks it read. */
  async markRead(
    organisationId: string,
    userId: string,
    notificationId: string,
  ): Promise<void> {
    const row = await this.ownNotification(
      organisationId,
      userId,
      notificationId,
    );
    if (row.readAt) return;
    await this.notifications.update({ id: row.id }, { readAt: new Date() });
  }

  async markAllRead(organisationId: string, userId: string): Promise<void> {
    const membership = await this.ownMembership(organisationId, userId);
    await this.notifications.update(
      { organisationId, membershipId: membership.id, readAt: IsNull() },
      { readAt: new Date() },
    );
  }

  /** Clears the bell: everything in it is hidden, and counts as read. */
  async clearAll(organisationId: string, userId: string): Promise<void> {
    const membership = await this.ownMembership(organisationId, userId);
    const now = new Date();
    await this.notifications.update(
      { organisationId, membershipId: membership.id, readAt: IsNull() },
      { readAt: now },
    );
    await this.notifications.update(
      { organisationId, membershipId: membership.id, clearedAt: IsNull() },
      { clearedAt: now },
    );
  }

  private async ownMembership(
    organisationId: string,
    userId: string,
  ): Promise<Membership> {
    const membership = await this.memberships.findOne({
      where: { organisationId, userId, status: MembershipStatus.ACTIVE },
    });
    if (!membership) {
      throw new ForbiddenException(
        'You do not have access to this organisation.',
      );
    }
    return membership;
  }

  /** Only the caller's own — anyone else's is "not found", not "forbidden",
   * so ids can't be probed. */
  private async ownNotification(
    organisationId: string,
    userId: string,
    notificationId: string,
  ): Promise<SmartAlertNotification> {
    const membership = await this.ownMembership(organisationId, userId);
    const row = await this.notifications.findOne({
      where: {
        id: notificationId,
        organisationId,
        membershipId: membership.id,
      },
    });
    if (!row) throw new NotFoundException('Notification not found.');
    return row;
  }

  private async flagsOf(
    notificationIds: string[],
  ): Promise<Map<string, SmartAlertFlag[]>> {
    const result = new Map<string, SmartAlertFlag[]>();
    if (notificationIds.length === 0) return result;
    const links = await this.notificationFlags.find({
      where: { notificationId: In(notificationIds) },
    });
    if (links.length === 0) return result;
    const flags = new Map(
      (
        await this.flags.find({
          where: { id: In([...new Set(links.map((link) => link.flagId))]) },
        })
      ).map((flag) => [flag.id, flag]),
    );
    for (const link of links) {
      const flag = flags.get(link.flagId);
      if (!flag) continue;
      result.set(link.notificationId, [
        ...(result.get(link.notificationId) ?? []),
        flag,
      ]);
    }
    return result;
  }
}

function summaryOf(
  row: SmartAlertNotification,
  flags: SmartAlertFlag[],
): NotificationSummary {
  const counts: AlertCounts = { under_hours: 0, over_hours: 0, non_work: 0 };
  for (const alert of Object.keys(counts) as SmartAlertKind[]) {
    counts[alert] = new Set(
      flags
        .filter((flag) => flag.alert === alert)
        .map((flag) => flag.membershipId),
    ).size;
  }
  return {
    id: row.id,
    dayKey: row.dayKey,
    weekStartKey:
      flags.find((flag) => flag.period === 'weekly')?.periodStart ?? null,
    people: new Set(flags.map((flag) => flag.membershipId)).size,
    counts,
    readAt: row.readAt ? row.readAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}
