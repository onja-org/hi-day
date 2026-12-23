import 'dotenv/config';
import { DataSource } from 'typeorm';
import { Activity } from './entities/activity.entity';
import { ActivitySample } from './entities/activity-sample.entity';
import { AppEvent } from './entities/app-event.entity';
import { AuditLog } from './entities/audit-log.entity';
import { ConsentRecord } from './entities/consent-record.entity';
import { Device } from './entities/device.entity';
import { DevicePairingRequest } from './entities/device-pairing-request.entity';
import { DeviceSession } from './entities/device-session.entity';
import { DisclosureVersion } from './entities/disclosure-version.entity';
import { Invitation } from './entities/invitation.entity';
import { InviteLink } from './entities/invite-link.entity';
import { Membership } from './entities/membership.entity';
import { Note } from './entities/note.entity';
import { Organisation } from './entities/organisation.entity';
import { OrganisationDeletionRequest } from './entities/organisation-deletion-request.entity';
import { Project } from './entities/project.entity';
import { ProjectMembership } from './entities/project-membership.entity';
import { ProjectTeam } from './entities/project-team.entity';
import { RefreshToken } from './entities/refresh-token.entity';
import { TwoFactorRecoveryCode } from './entities/two-factor-recovery-code.entity';
import { TwoFactorTrustedBrowser } from './entities/two-factor-trusted-browser.entity';
import { SavedReport } from './entities/saved-report.entity';
import { SummaryEmailSend } from './entities/summary-email-send.entity';
import { SmartAlertCheck } from './entities/smart-alert-check.entity';
import { SmartAlertEmailFlag } from './entities/smart-alert-email-flag.entity';
import { SmartAlertEmail } from './entities/smart-alert-email.entity';
import { SmartAlertFlag } from './entities/smart-alert-flag.entity';
import { SmartAlertNotificationFlag } from './entities/smart-alert-notification-flag.entity';
import { SmartAlertNotification } from './entities/smart-alert-notification.entity';
import { SmartAlertSettingsVersion } from './entities/smart-alert-settings.entity';
import { Screenshot } from './entities/screenshot.entity';
import { Subscription } from './entities/subscription.entity';
import { Task } from './entities/task.entity';
import { Team } from './entities/team.entity';
import { TeamMembership } from './entities/team-membership.entity';
import { TimeEntry } from './entities/time-entry.entity';
import { TimeEntryPause } from './entities/time-entry-pause.entity';
import { TimesheetReason } from './entities/timesheet-reason.entity';
import { JobSite } from './entities/job-site.entity';
import { WorkClassification } from './entities/work-classification.entity';
import { UrlSession } from './entities/url-session.entity';
import { User } from './entities/user.entity';

export default new DataSource({
  type: 'postgres',
  url: process.env.DATABASE_URL,
  entities: [
    Organisation,
    OrganisationDeletionRequest,
    User,
    Membership,
    Team,
    TeamMembership,
    Project,
    ProjectMembership,
    ProjectTeam,
    Task,
    Invitation,
    InviteLink,
    AuditLog,
    RefreshToken,
    TwoFactorRecoveryCode,
    TwoFactorTrustedBrowser,
    Device,
    DevicePairingRequest,
    DeviceSession,
    TimeEntry,
    Activity,
    ActivitySample,
    TimeEntry,
    TimeEntryPause,
    TimesheetReason,
    JobSite,
    WorkClassification,
    UrlSession,
    AppEvent,
    Screenshot,
    DisclosureVersion,
    ConsentRecord,
    Note,
    SavedReport,
    SummaryEmailSend,
    SmartAlertSettingsVersion,
    SmartAlertFlag,
    SmartAlertCheck,
    SmartAlertEmail,
    SmartAlertEmailFlag,
    SmartAlertNotification,
    SmartAlertNotificationFlag,
    Subscription,
  ],
  // Both extensions, so the one data source serves the TypeScript CLI in
  // development and the compiled build in a container — where there is no
  // ts-node and the files are .js. A .ts-only glob silently matches nothing
  // in dist, which looks like "no migrations to run" rather than an error.
  migrations: [__dirname + '/migrations/*.{ts,js}'],
});
