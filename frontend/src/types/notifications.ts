import type { ApiResult } from "./api";

export type AlertKind = "under_hours" | "over_hours" | "non_work";

/** One smart alerts morning in the notification bell. */
export type NotificationSummary = {
  id: string;
  /** The day just ended it reports on, YYYY-MM-DD. */
  dayKey: string;
  /** Last week's first day, on a week-start morning; otherwise null. */
  weekStartKey: string | null;
  people: number;
  /** How many people each alert caught. */
  counts: Record<AlertKind, number>;
  readAt: string | null;
  createdAt: string;
};

export type NotificationList = {
  unreadCount: number;
  items: NotificationSummary[];
};

/** One flagged person in an opened notification. */
export type NotificationLine = {
  /** The flag behind it, for marking it read or deleting it. */
  flagId: string;
  /** When you opened or marked it read; null while unread. */
  viewedAt: string | null;
  alert: AlertKind;
  period: "daily" | "weekly";
  /** First day of the day or week flagged, YYYY-MM-DD. */
  periodStart: string;
  name: string;
  /** The teams they're on, A–Z; empty when none. */
  teamNames: string[];
  /** Hours alerts; null for non-work. */
  workedSeconds: number | null;
  expectedSeconds: number | null;
  /** Non-work alerts; null for hours. */
  details: {
    nonWorkSeconds: number;
    trackedSeconds: number;
    top: { kind: "app" | "site"; name: string; seconds: number }[];
  } | null;
  gapSeconds: number;
  /** In-app link to their activity. */
  path: string;
  /** Their Timesheet for that day, whatever the alert. */
  timesheetPath: string;
};

export type NotificationDetail = NotificationSummary & { lines: NotificationLine[] };

export type NotificationListResult = ApiResult<{ list: NotificationList }>;
export type NotificationDetailResult = ApiResult<{ notification: NotificationDetail }>;
export type MarkNotificationReadResult = ApiResult;
