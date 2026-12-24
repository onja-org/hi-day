import type { ApiResult } from "./api";
import type { MembershipRole } from "./membership";

export type InvitationStatus = "pending" | "accepted" | "revoked" | "expired";

export type PendingInvitation = {
  id: string;
  email: string;
  role: MembershipRole;
  teamIds: string[];
  projectIds: string[];
  status: InvitationStatus;
  createdAt: string;
  expiresAt: string | null;
};

export type GetPendingInvitationsResult =
  | { ok: true; invitations: PendingInvitation[] }
  | { ok: false; message: string };

export type InviteEntryInput = {
  email: string;
  role: MembershipRole;
  teamIds?: string[];
  projectIds?: string[];
};

export type InviteOutcome = "sent" | "resent" | "already_member" | "invalid";

export type InviteEntryResult = {
  email: string;
  outcome: InviteOutcome;
  message?: string;
  /**
   * The join link, where the backend could not email it — a self-hosted
   * install with no email provider configured. Email is optional there, so
   * the invitation has to reach its recipient some other way and the admin
   * who created it is the one who can pass it on.
   *
   * Absent on any installation that sends mail, Hi Day Cloud included.
   */
  acceptUrl?: string;
};

export type InviteMembersResult = ApiResult<{ results: InviteEntryResult[] }>;

export type InvitationActionResult = ApiResult;

export type InvitationPreview = {
  status: InvitationStatus | "not_found";
  email?: string;
  organisationName?: string;
  role?: MembershipRole;
  teamNames?: string[];
  accountAlreadyExists?: boolean;
};

export type GetInvitationPreviewResult =
  | { ok: true; preview: InvitationPreview }
  | { ok: false; message: string };

export type AcceptInvitationInput = {
  password?: string;
  /** An existing account's password, for someone who can't log in first. */
  currentPassword?: string;
  /** Asked for after repeated wrong passwords, as on login. */
  captchaToken?: string;
  firstName?: string;
  lastName?: string;
};

export type AcceptInvitationResult = ApiResult<
  {
    /** Right password, two-step login on: not joined yet, the code comes next. */
    twoFactorRequired?: boolean;
  },
  {
    accountExists?: boolean;
    /** Too many wrong passwords: solve the captcha before trying again. */
    captchaRequired?: boolean;
  }
>;

