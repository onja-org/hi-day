import type { ApiResult } from "./api";
import type {
  AllowedApps,
  AppUrlTracking,
  TimesheetModifyTime,
} from "./organisation";
import type { SummaryFrequency } from "./summaryEmails";

export type MembershipRole = "admin" | "manager" | "member" | "finance";

export type MembershipStatus = "active" | "deactivated";

export type ActiveMember = {
  id: string;
  userId: string;
  email: string;
  name: string | null;
  role: MembershipRole;
  teamIds: string[];
  status: MembershipStatus;
  joinedAt: string;
  /** Whether they log in with a code from an authenticator app too. */
  twoFactorEnabled: boolean;
  /** Which disclosure/consent text this person sees — see CONTEXT.md's Disclosure region entry. `null` means the org's region-less default. */
  disclosureRegion: string | null;
  /** Their own IANA zone; null until a client has reported one. */
  timezone: string | null;
  /** Per-member override of the org's Track apps & URLs default; `null` inherits. */
  appUrlTracking: AppUrlTracking | null;
  /** Per-member override of the org's Record activity default; `null` inherits. */
  activityTrackingEnabled: boolean | null;
  /** Per-member override of the org's "Members can see their own activity"
   * default; `null` inherits. */
  canViewOwnActivity: boolean | null;
  /** `null` inherits the organisation's; `0` is "None". */
  screenshotFrequencySeconds: number | null;
  /** `null` inherits the organisation's screenshot-deletion setting. */
  canDeleteScreenshots: boolean | null;
  /** `null` inherits the organisation's Projects default; a boolean overrides it either way. */
  projectsEnabled: boolean | null;
  /** `null` means inherit the organisation's Allowed apps default. */
  allowedApps: AllowedApps | null;
  /** Work time limit overrides; each `null` inherits the organisation's. */
  expectedWorkDays: number[] | null;
  trackingDisabledDays: number[] | null;
  expectedWeeklyHours: number | null;
  expectedDailyHours: number | null;
  weeklyLimitHours: number | null;
  dailyLimitHours: number | null;
  /** Per-member override of the org's Timesheets "Modify time" default; `null` inherits. */
  timesheetModifyTime: TimesheetModifyTime | null;
  /** Per-member override of the org's Timesheets "Require approval" default; `null` inherits. */
  timesheetRequireApproval: boolean | null;
  /** Whether they manage at least one team — who team summary emails can
   * go to, besides admins. */
  managesTeam: boolean;
  /** Per-member overrides of the summary email defaults; `null` inherits. */
  personalSummaryEmails: SummaryFrequency | null;
  teamSummaryEmails: SummaryFrequency | null;
};

/** A Members-page row — see the backend's ActiveMemberListItem. */
export type ActiveMemberListItem = ActiveMember & {
  /** Direct project memberships only, not access via a team. */
  projectIds: string[];
};

export type PasswordResetResult = {
  membershipId: string;
  email: string | null;
  outcome: "sent" | "skipped";
  message?: string;
};

export type SendPasswordResetsResult = ApiResult<{ results: PasswordResetResult[] }>;

export type TwoFactorResetResult = {
  membershipId: string;
  email: string | null;
  outcome: "reset" | "skipped";
  message?: string;
};

export type ResetMembersTwoFactorResult = ApiResult<{ results: TwoFactorResetResult[] }>;

export type GetActiveMembersResult =
  | { ok: true; members: ActiveMemberListItem[] }
  | { ok: false; message: string };

export type UpdateMembershipInput = {
  role?: MembershipRole;
  deactivate?: boolean;
  disclosureRegion?: string | null;
  firstName?: string;
  lastName?: string;
  /** `null` clears the override; omit to leave the override as-is. */
  appUrlTracking?: AppUrlTracking | null;
  /** `null` clears the override; omit to leave the override as-is. */
  activityTrackingEnabled?: boolean | null;
  /** `null` clears the override; omit to leave the override as-is. */
  canViewOwnActivity?: boolean | null;
  screenshotFrequencySeconds?: number | null;
  canDeleteScreenshots?: boolean | null;
  projectsEnabled?: boolean | null;
  allowedApps?: AllowedApps | null;
  expectedWorkDays?: number[] | null;
  trackingDisabledDays?: number[] | null;
  expectedWeeklyHours?: number | null;
  expectedDailyHours?: number | null;
  weeklyLimitHours?: number | null;
  dailyLimitHours?: number | null;
  /** `null` clears the override; omit to leave the override as-is. */
  timesheetModifyTime?: TimesheetModifyTime | null;
  /** `null` clears the override; omit to leave the override as-is. */
  timesheetRequireApproval?: boolean | null;
  personalSummaryEmails?: SummaryFrequency | null;
  teamSummaryEmails?: SummaryFrequency | null;
};

export type UpdateMembershipResult = ApiResult<{ member: ActiveMember }>;
