import {
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import type { Request, Response } from 'express';
import { DataSource, QueryFailedError, Repository } from 'typeorm';
import { AuditLogService } from '../../audit-log/services/audit-log.service';
import { recordAnalyticsEvent } from '../../common/analytics';
import {
  buildSessionCookieOptions,
  readCookie,
} from '../../common/cookies.util';
import {
  clearSessionCookies,
  setAccessTokenCookie,
  setSessionCookies,
} from '../../common/session-cookies.util';
import { DeviceSessionService } from '../../devices/services/device-session.service';
import { Membership } from '../../database/entities/membership.entity';
import { MembershipStatus } from '../../database/entities/membership-status.enum';
import { User } from '../../database/entities/user.entity';
import { EmailService } from '../../email/services/email.service';
import { OrganisationsService } from '../../organisations/services/organisations.service';
import { TimeEntriesService } from '../../time-entries/services/time-entries.service';
import { CreateAccountDto } from '../dto/create-account.dto';
import { ForgotPasswordDto } from '../dto/forgot-password.dto';
import { LoginDto } from '../dto/login.dto';
import { ResendVerificationDto } from '../dto/resend-verification.dto';
import { ResetPasswordDto } from '../dto/reset-password.dto';
import { SetPasswordDto } from '../dto/set-password.dto';
import {
  PASSWORD_CONTAINS_EMAIL_MESSAGE,
  passwordContainsEmail,
} from '../dto/password-policy';
import { TwoFactorLoginDto } from '../dto/two-factor-login.dto';
import { UpdateProfileDto } from '../dto/update-profile.dto';
import { AccessTokenService } from './access-token.service';
import { CaptchaService } from './captcha.service';
import { LoginAttemptTracker } from './login-attempt-tracker.service';
import { PasswordService } from './password.service';
import {
  RefreshTokenRotation,
  RefreshTokenService,
} from './refresh-token.service';
import {
  ACCESS_TOKEN_COOKIE,
  REFRESH_TOKEN_COOKIE,
  TokenService,
} from './token.service';
import {
  TRUSTED_BROWSER_COOKIE,
  TRUSTED_BROWSER_TTL_MS,
  TwoFactorService,
} from './two-factor.service';

const EMAIL_VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000;
const PASSWORD_RESET_TTL_MS = 60 * 60 * 1000;
const SIGNUP_RESPONSE_MESSAGE = 'Check your email to set your password.';
const RESEND_VERIFICATION_RESPONSE_MESSAGE =
  "If that email is awaiting verification, we've sent a new link.";
const FORGOT_PASSWORD_RESPONSE_MESSAGE =
  "If that email has an account, we've sent a password reset link.";
const INVALID_LOGIN_MESSAGE = 'Invalid email or password.';
const DEACTIVATED_MESSAGE =
  'Your account has been deactivated. Contact an admin of your organisation if you believe this is a mistake.';
const CHOOSE_ORGANISATION_VIA_WEB_MESSAGE =
  'You belong to more than one organisation. Log in to the desktop app through the web app to choose which one this device is for.';
const INVALID_OR_EXPIRED_LINK_MESSAGE = 'This link is invalid or has expired.';
const SESSION_EXPIRED_MESSAGE = 'Session expired. Please log in again.';
const TWO_FACTOR_REQUIRED_MESSAGE =
  'Enter the 6-digit code from your authenticator app.';
const TWO_FACTOR_CHALLENGE_EXPIRED_MESSAGE =
  'Your log in timed out. Enter your email and password again.';
const TWO_FACTOR_WRONG_CODE_MESSAGE =
  "That code didn't work. Check your app and try again.";
const TWO_FACTOR_TOO_MANY_WRONG_CODES_MESSAGE =
  'Too many wrong codes. Enter your email and password again.';
const TWO_FACTOR_DESKTOP_PASSWORD_LOGIN_MESSAGE =
  'Two-step login is on for this account. Update the Hi Day app and sign in through your browser.';
export const TWO_FACTOR_CHALLENGE_COOKIE = 'two_factor_challenge';
const TWO_FACTOR_CHALLENGE_TTL_MS = 5 * 60 * 1000;
const POSTGRES_UNIQUE_VIOLATION = '23505';
const DUMMY_PASSWORD_HASH =
  '$argon2id$v=19$m=65536,t=3,p=4$EdLgXk5ViQoSXTFItKblvQ$/dRGHQlCkWNFJX/M1z2MfiETG+HUWqdGGuZBfni0RRk';

export interface UserProfile {
  /** Lets the web app keep per-person browser data (e.g. favourite reports) apart on a shared computer. */
  id: string;
  email: string;
  name: string | null;
  firstName: string | null;
  lastName: string | null;
  avatarUrl: string | null;
  /** Null until a client has reported one — see `User.timezone`. */
  timezone: string | null;
}

@Injectable()
export class AuthService {
  constructor(
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(Membership)
    private readonly memberships: Repository<Membership>,
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly configService: ConfigService,
    private readonly passwordService: PasswordService,
    private readonly tokenService: TokenService,
    private readonly accessTokenService: AccessTokenService,
    private readonly refreshTokenService: RefreshTokenService,
    private readonly emailService: EmailService,
    private readonly organisationsService: OrganisationsService,
    private readonly auditLogService: AuditLogService,
    private readonly loginAttemptTracker: LoginAttemptTracker,
    private readonly captchaService: CaptchaService,
    private readonly deviceSessionService: DeviceSessionService,
    private readonly timeEntriesService: TimeEntriesService,
    private readonly twoFactorService: TwoFactorService,
  ) {}

  async signUp(dto: CreateAccountDto): Promise<{ message: string }> {
    const existingUser = await this.users.findOne({
      where: { email: dto.email },
    });

    if (existingUser) {
      const organisationName = await this.resolveOrganisationNameForUser(
        existingUser.id,
        existingUser.pendingOrganisationName,
      );
      await this.emailService.sendDuplicateRegistrationNotice(
        dto.email,
        organisationName,
      );
      return { message: SIGNUP_RESPONSE_MESSAGE };
    }

    const emailVerificationToken = this.tokenService.generateToken();
    const emailVerificationExpiresAt = new Date(
      Date.now() + EMAIL_VERIFICATION_TTL_MS,
    );

    const user = await this.users
      .save(
        this.users.create({
          email: dto.email,
          name: `${dto.firstName} ${dto.lastName}`,
          firstName: dto.firstName,
          lastName: dto.lastName,
          passwordHash: null,
          emailVerificationToken,
          emailVerificationExpiresAt,
          pendingOrganisationName: dto.companyName,
          pendingOrganisationAddress: dto.address,
          pendingOrganisationWebsite: dto.website ?? null,
        }),
      )
      .catch((error: unknown) => {
        if (this.isUniqueViolation(error)) {
          return null;
        }
        throw error;
      });

    if (!user) {
      const conflictingUser = await this.users.findOneOrFail({
        where: { email: dto.email },
      });
      const organisationName = await this.resolveOrganisationNameForUser(
        conflictingUser.id,
        conflictingUser.pendingOrganisationName,
      );
      await this.emailService.sendDuplicateRegistrationNotice(
        dto.email,
        organisationName,
      );
      return { message: SIGNUP_RESPONSE_MESSAGE };
    }

    await this.emailService.sendSetPasswordEmail(
      dto.email,
      emailVerificationToken,
      dto.companyName,
    );

    return { message: SIGNUP_RESPONSE_MESSAGE };
  }

  async resendVerificationEmail(
    dto: ResendVerificationDto,
  ): Promise<{ message: string }> {
    const user = await this.users.findOne({ where: { email: dto.email } });

    if (user && !user.passwordHash) {
      const emailVerificationToken = this.tokenService.generateToken();
      const emailVerificationExpiresAt = new Date(
        Date.now() + EMAIL_VERIFICATION_TTL_MS,
      );

      await this.users.update(user.id, {
        emailVerificationToken,
        emailVerificationExpiresAt,
      });

      await this.emailService.sendSetPasswordEmail(
        dto.email,
        emailVerificationToken,
        user.pendingOrganisationName!,
      );
    }

    return { message: RESEND_VERIFICATION_RESPONSE_MESSAGE };
  }

  async setPassword(
    dto: SetPasswordDto,
    response: Response,
  ): Promise<{ message: string }> {
    const user = await this.users.findOne({
      where: { emailVerificationToken: dto.token },
    });

    if (
      !user ||
      !user.emailVerificationExpiresAt ||
      user.emailVerificationExpiresAt < new Date()
    ) {
      throw new UnprocessableEntityException(INVALID_OR_EXPIRED_LINK_MESSAGE);
    }

    if (passwordContainsEmail(dto.password, user.email)) {
      throw new UnprocessableEntityException(PASSWORD_CONTAINS_EMAIL_MESSAGE);
    }

    const passwordHash = await this.passwordService.hash(dto.password);
    let refreshToken = '';

    await this.dataSource.transaction(async (manager) => {
      // Consume the token in the same statement that checks it. A
      // double-submit sends two requests that both pass the lookup above;
      // the second one waits on this row, then finds the token gone and
      // stops here instead of founding a second organisation.
      const consumed = await manager.update(
        User,
        { id: user.id, emailVerificationToken: dto.token },
        {
          passwordHash,
          emailVerifiedAt: new Date(),
          emailVerificationToken: null,
          emailVerificationExpiresAt: null,
          pendingOrganisationName: null,
          pendingOrganisationAddress: null,
          pendingOrganisationWebsite: null,
          // The same report serves this person and the organisation below.
          ...(dto.timezone ? { timezone: dto.timezone } : {}),
        },
      );

      if (consumed.affected !== 1) {
        throw new UnprocessableEntityException(INVALID_OR_EXPIRED_LINK_MESSAGE);
      }

      await this.organisationsService.createForUser(manager, user.id, {
        name: user.pendingOrganisationName!,
        address: user.pendingOrganisationAddress,
        website: user.pendingOrganisationWebsite,
        timezone: dto.timezone,
      });

      refreshToken = await this.refreshTokenService.issue(manager, user.id);
    });

    const accessToken = await this.accessTokenService.sign(user.id);
    setSessionCookies(response, accessToken, refreshToken, this.configService);

    return { message: 'Password set. You are now signed in.' };
  }

  async login(
    dto: LoginDto,
    request: Request,
    response: Response,
  ): Promise<{
    message: string;
    deviceId?: string;
    deviceToken?: string;
    twoFactorRequired?: boolean;
  }> {
    const check = await this.checkPassword(
      {
        email: dto.email,
        password: dto.password,
        captchaToken: dto.captchaToken,
        // Not for the desktop app's password form, which is refused below.
        allowTrustedBrowser: !dto.deviceFingerprint,
      },
      request,
    );

    if (!check.ok) {
      recordAnalyticsEvent('login_failed', { email: dto.email });
      throw new UnauthorizedException({
        message: INVALID_LOGIN_MESSAGE,
        captchaRequired: check.captchaRequired,
      });
    }

    const { user, twoFactorEnabled, trustedBrowser } = check;

    await this.assertHasActiveMembership(user.id);

    // The desktop app's old password form, kept for builds that predate
    // pairing (ADR-0009), has no code step. Pairing is approved from a
    // browser that already passed two-step login, so it stays the way in.
    if (dto.deviceFingerprint && twoFactorEnabled) {
      throw new ForbiddenException(TWO_FACTOR_DESKTOP_PASSWORD_LOGIN_MESSAGE);
    }

    if (dto.deviceFingerprint) {
      const activeMemberships = await this.memberships.find({
        where: { userId: user.id, status: MembershipStatus.ACTIVE },
        take: 2,
      });

      // A password login has no way to say which organisation the device
      // belongs to; pairing through the web app does.
      if (activeMemberships.length > 1) {
        throw new ForbiddenException(CHOOSE_ORGANISATION_VIA_WEB_MESSAGE);
      }
      const activeMembership = activeMemberships[0];

      const { deviceId, token: deviceToken } =
        await this.dataSource.transaction((manager) =>
          this.deviceSessionService.upsertOnLogin(manager, {
            userId: user.id,
            organisationId: activeMembership.organisationId,
            deviceFingerprint: dto.deviceFingerprint!,
            platform: dto.platform!,
            osVersion: dto.osVersion,
            hostname: dto.hostname,
            appVersion: dto.appVersion,
          }),
        );

      await this.auditLogService.record(this.dataSource.manager, {
        action: 'login',
        actorUserId: user.id,
      });
      recordAnalyticsEvent('login_succeeded', { userId: user.id });

      return { message: 'Logged in.', deviceId, deviceToken };
    }

    if (twoFactorEnabled && !trustedBrowser) {
      return this.startTwoFactorChallenge(user.id, response);
    }

    await this.startWebSession(
      user.id,
      response,
      trustedBrowser ? { twoFactor: true, trustedBrowser: true } : {},
    );

    return { message: 'Logged in.' };
  }

  /**
   * The second half of a log in with two-step login on: the browser
   * carries the challenge cookie `login` set, plus a code from the app or
   * a recovery code. Wrong codes count against the same per-email tracker
   * as wrong passwords; once that wants a captcha the challenge is thrown
   * away and the person starts again from the password, captcha and all.
   * With `rememberBrowser`, this browser skips the code step from then on.
   */
  async verifyTwoFactorLogin(
    dto: TwoFactorLoginDto,
    request: Request,
    response: Response,
  ): Promise<{ message: string }> {
    const { user, usedRecoveryCode } = await this.checkTwoFactorCode(
      dto.code,
      request,
      response,
    );

    // Five minutes is long enough for an admin to have deactivated them.
    await this.assertHasActiveMembership(user.id);
    await this.startWebSession(user.id, response, {
      twoFactor: true,
      usedRecoveryCode,
    });

    if (dto.rememberBrowser) {
      await this.trustThisBrowser(user.id, response);
    }

    return { message: 'Logged in.' };
  }

  /**
   * The password step, shared by login and the invitation page so a
   * password typed on either counts against the same per-email limit and
   * captcha. It never starts a session: the caller does that, or starts the
   * code step when `twoFactorEnabled && !trustedBrowser`.
   */
  async checkPassword(
    input: {
      email: string;
      password: string;
      captchaToken?: string;
      /** Whether a "don't ask again" browser may stand in for the code. */
      allowTrustedBrowser: boolean;
    },
    request: Request,
  ): Promise<
    | { ok: false; captchaRequired: boolean }
    | {
        ok: true;
        user: User;
        twoFactorEnabled: boolean;
        trustedBrowser: boolean;
      }
  > {
    const { email } = input;
    const captchaSolved = this.loginAttemptTracker.requiresCaptcha(email);
    if (captchaSolved) {
      const captchaValid = await this.captchaService.verify(input.captchaToken);

      if (!captchaValid) {
        return { ok: false, captchaRequired: true };
      }
    }

    const user = await this.users.findOne({ where: { email } });

    const passwordMatches = await this.passwordService.verify(
      user?.passwordHash ?? DUMMY_PASSWORD_HASH,
      input.password,
    );

    if (!user || !user.passwordHash || !passwordMatches) {
      this.loginAttemptTracker.recordFailure(email);
      return {
        ok: false,
        captchaRequired: this.loginAttemptTracker.requiresCaptcha(email),
      };
    }

    const twoFactorEnabled = this.twoFactorService.isEnabled(user);
    // A browser that already passed the code step and was told "don't ask
    // again" stands in for the code.
    const trustedBrowser =
      twoFactorEnabled &&
      input.allowTrustedBrowser &&
      (await this.twoFactorService.isTrustedBrowser(
        user.id,
        readCookie(request, TRUSTED_BROWSER_COOKIE),
      ));

    // With two-step login on, the password alone proves nothing yet: the
    // count of wrong attempts carries on into the code step and is only
    // cleared once a code is right, so guessing codes costs the same
    // captchas guessing passwords does. Behind a solved captcha the code
    // step gets one try; a wrong one asks for the captcha again.
    if (!twoFactorEnabled || trustedBrowser) {
      this.loginAttemptTracker.reset(email);
    } else if (captchaSolved) {
      this.loginAttemptTracker.allowOneMoreAttempt(email);
    }

    return { ok: true, user, twoFactorEnabled, trustedBrowser };
  }

  /** Sets the challenge cookie the code step reads back. */
  async startTwoFactorChallenge(
    userId: string,
    response: Response,
  ): Promise<{ message: string; twoFactorRequired: true }> {
    const challenge = await this.twoFactorService.startChallenge(userId);
    response.cookie(
      TWO_FACTOR_CHALLENGE_COOKIE,
      challenge,
      buildSessionCookieOptions(
        TWO_FACTOR_CHALLENGE_TTL_MS,
        this.configService,
      ),
    );
    return { message: TWO_FACTOR_REQUIRED_MESSAGE, twoFactorRequired: true };
  }

  /**
   * The code step, shared by login and the invitation page: the browser
   * carries the challenge cookie `startTwoFactorChallenge` set, plus a code
   * from the app or a recovery code. Throws on anything but a right code.
   * It never starts a session.
   *
   * With `expectedUserId`, a challenge belonging to anyone else counts as
   * no challenge at all, and is left untouched.
   */
  async checkTwoFactorCode(
    code: string,
    request: Request,
    response: Response,
    expectedUserId?: string,
  ): Promise<{ user: User; usedRecoveryCode: boolean }> {
    const challenge = readCookie(request, TWO_FACTOR_CHALLENGE_COOKIE);
    const owner = challenge
      ? await this.twoFactorService.findChallengeOwner(challenge)
      : null;
    const user =
      owner && (!expectedUserId || owner.id === expectedUserId) ? owner : null;

    if (!user) {
      this.clearTwoFactorChallengeCookie(response);
      throw new UnauthorizedException({
        message: TWO_FACTOR_CHALLENGE_EXPIRED_MESSAGE,
        restart: true,
      });
    }

    if (this.loginAttemptTracker.requiresCaptcha(user.email)) {
      await this.abandonTwoFactorChallenge(user.id, response);
    }

    const check = await this.twoFactorService.checkCode(user, code);

    if (!check.ok) {
      this.loginAttemptTracker.recordFailure(user.email);
      recordAnalyticsEvent('login_two_factor_failed', { userId: user.id });
      if (this.loginAttemptTracker.requiresCaptcha(user.email)) {
        await this.abandonTwoFactorChallenge(user.id, response);
      }
      throw new UnauthorizedException({
        message: TWO_FACTOR_WRONG_CODE_MESSAGE,
      });
    }

    this.loginAttemptTracker.reset(user.email);
    await this.twoFactorService.endChallenge(user.id);
    this.clearTwoFactorChallengeCookie(response);

    return { user, usedRecoveryCode: check.usedRecoveryCode };
  }

  async trustThisBrowser(userId: string, response: Response): Promise<void> {
    const trustToken = await this.twoFactorService.trustBrowser(userId);
    response.cookie(
      TRUSTED_BROWSER_COOKIE,
      trustToken,
      buildSessionCookieOptions(TRUSTED_BROWSER_TTL_MS, this.configService),
    );
  }

  /**
   * Signs every other browser out and keeps this one signed in, for a
   * change to how the account logs in (turning two-step login on or
   * off). Paired devices are left alone, as with ordinary logout
   * (ADR-0017): they were approved from a signed-in browser, and nothing
   * about them changed.
   */
  async restartWebSession(userId: string, response: Response): Promise<void> {
    let refreshToken = '';
    await this.dataSource.transaction(async (manager) => {
      await this.refreshTokenService.revokeAll(manager, userId);
      await this.accessTokenService.endAllSessions(manager, userId);
      refreshToken = await this.refreshTokenService.issue(manager, userId);
    });

    // After the commit, so it carries the bumped session version.
    const accessToken = await this.accessTokenService.sign(userId);
    setSessionCookies(response, accessToken, refreshToken, this.configService);
  }

  private async startWebSession(
    userId: string,
    response: Response,
    auditMetadata: Record<string, unknown>,
  ): Promise<void> {
    const accessToken = await this.accessTokenService.sign(userId);
    const refreshToken = await this.refreshTokenService.issue(
      this.dataSource.manager,
      userId,
    );
    setSessionCookies(response, accessToken, refreshToken, this.configService);

    await this.auditLogService.record(this.dataSource.manager, {
      action: 'login',
      actorUserId: userId,
      ...(Object.keys(auditMetadata).length > 0
        ? { metadata: auditMetadata }
        : {}),
    });
    recordAnalyticsEvent('login_succeeded', { userId });
  }

  private async assertHasActiveMembership(userId: string): Promise<void> {
    const hasActiveMembership = await this.memberships.exists({
      where: { userId, status: MembershipStatus.ACTIVE },
    });

    if (!hasActiveMembership) {
      recordAnalyticsEvent('login_blocked_deactivated', { userId });
      throw new ForbiddenException(DEACTIVATED_MESSAGE);
    }
  }

  private async abandonTwoFactorChallenge(
    userId: string,
    response: Response,
  ): Promise<never> {
    await this.twoFactorService.endChallenge(userId);
    this.clearTwoFactorChallengeCookie(response);
    throw new HttpException(
      {
        message: TWO_FACTOR_TOO_MANY_WRONG_CODES_MESSAGE,
        captchaRequired: true,
        restart: true,
      },
      HttpStatus.UNAUTHORIZED,
    );
  }

  private clearTwoFactorChallengeCookie(response: Response): void {
    response.clearCookie(TWO_FACTOR_CHALLENGE_COOKIE, { path: '/' });
  }

  async forgotPassword(dto: ForgotPasswordDto): Promise<{ message: string }> {
    const user = await this.users.findOne({ where: { email: dto.email } });

    if (user?.passwordHash) {
      const passwordResetToken = this.tokenService.generateToken();
      const passwordResetExpiresAt = new Date(
        Date.now() + PASSWORD_RESET_TTL_MS,
      );

      await this.users.update(user.id, {
        passwordResetToken,
        passwordResetExpiresAt,
      });

      const organisationName = await this.resolveOrganisationNameForUser(
        user.id,
        user.pendingOrganisationName,
      );
      await this.emailService.sendPasswordResetEmail(
        dto.email,
        passwordResetToken,
        organisationName,
      );
    } else if (user && !user.passwordHash) {
      const emailVerificationToken = this.tokenService.generateToken();
      const emailVerificationExpiresAt = new Date(
        Date.now() + EMAIL_VERIFICATION_TTL_MS,
      );

      await this.users.update(user.id, {
        emailVerificationToken,
        emailVerificationExpiresAt,
      });

      await this.emailService.sendSetPasswordEmail(
        dto.email,
        emailVerificationToken,
        user.pendingOrganisationName!,
      );
    }

    return { message: FORGOT_PASSWORD_RESPONSE_MESSAGE };
  }

  async resetPassword(
    dto: ResetPasswordDto,
    response: Response,
  ): Promise<{ message: string; twoFactorRequired?: boolean }> {
    const user = await this.users.findOne({
      where: { passwordResetToken: dto.token },
    });

    if (
      !user ||
      !user.passwordResetExpiresAt ||
      user.passwordResetExpiresAt < new Date()
    ) {
      throw new UnprocessableEntityException(INVALID_OR_EXPIRED_LINK_MESSAGE);
    }

    if (passwordContainsEmail(dto.password, user.email)) {
      throw new UnprocessableEntityException(PASSWORD_CONTAINS_EMAIL_MESSAGE);
    }

    const passwordHash = await this.passwordService.hash(dto.password);
    // The reset link proves only access to the inbox, which is exactly
    // what two-step login is there to not be enough. Such a person sets
    // their new password here and then logs in, code and all.
    const twoFactorEnabled = this.twoFactorService.isEnabled(user);
    let refreshToken = '';

    await this.dataSource.transaction(async (manager) => {
      // Same guard as setPassword: only the request that clears the token
      // goes on to rotate sessions; a concurrent duplicate stops here.
      const consumed = await manager.update(
        User,
        { id: user.id, passwordResetToken: dto.token },
        {
          passwordHash,
          passwordResetToken: null,
          passwordResetExpiresAt: null,
        },
      );

      if (consumed.affected !== 1) {
        throw new UnprocessableEntityException(INVALID_OR_EXPIRED_LINK_MESSAGE);
      }

      // Ends every session, including access tokens that haven't expired.
      // The new access token below is signed after this commits, so it
      // carries the bumped version and this browser stays signed in.
      await this.refreshTokenService.revokeAll(manager, user.id);
      await this.accessTokenService.endAllSessions(manager, user.id);
      // Someone else may have known the old password, and a browser they
      // had trusted would skip the code with the new one.
      await this.twoFactorService.forgetTrustedBrowsers(manager, user.id);
      if (!twoFactorEnabled) {
        refreshToken = await this.refreshTokenService.issue(manager, user.id);
      }

      await this.auditLogService.record(manager, {
        action: 'password_reset',
        actorUserId: user.id,
      });
    });

    await this.signOutAllDevices(user.id);
    recordAnalyticsEvent('password_reset_completed', { userId: user.id });

    if (twoFactorEnabled) {
      clearSessionCookies(response);
      return {
        message: 'Password reset. Log in with your new password.',
        twoFactorRequired: true,
      };
    }

    const accessToken = await this.accessTokenService.sign(user.id);
    setSessionCookies(response, accessToken, refreshToken, this.configService);

    return { message: 'Password reset. You are now signed in.' };
  }

  async refresh(
    request: Request,
    response: Response,
  ): Promise<{ message: string }> {
    const presentedToken = readCookie(request, REFRESH_TOKEN_COOKIE);

    // Clear on a failed refresh, or the browser retries the same doomed
    // token on every page load. Only here: a request that never reaches the
    // rotation says nothing about whether the token is still good.
    if (!presentedToken) {
      clearSessionCookies(response);
      throw new UnauthorizedException(SESSION_EXPIRED_MESSAGE);
    }

    let rotation: RefreshTokenRotation;
    try {
      rotation = await this.dataSource.transaction((manager) =>
        this.refreshTokenService.rotate(manager, presentedToken),
      );
    } catch (error) {
      clearSessionCookies(response);
      throw error;
    }

    if (rotation.outcome === 'reuse_detected') {
      // A stolen token was replayed. End every web session — refresh and
      // access tokens alike — in a transaction of its own: done inside the
      // rotation's, the error below would roll it back and the thief would
      // lose nothing.
      await this.endAllWebSessions(rotation.userId);
      clearSessionCookies(response);
      throw new UnauthorizedException(SESSION_EXPIRED_MESSAGE);
    }

    const accessToken = await this.accessTokenService.sign(rotation.userId);

    if (rotation.outcome === 'raced') {
      // A concurrent refresh already rotated this token, and its response
      // carries the new refresh cookie. Setting one here too would let
      // whichever response lands last decide which token the browser keeps.
      setAccessTokenCookie(response, accessToken, this.configService);
      return { message: 'Session refreshed.' };
    }

    setSessionCookies(
      response,
      accessToken,
      rotation.token,
      this.configService,
    );

    return { message: 'Session refreshed.' };
  }

  /**
   * Ends only *this* web session — the refresh token this browser was
   * carrying. Deliberately does not touch paired devices (see
   * `logoutEverywhere` for that): device pairing is meant to survive
   * ordinary logout, since otherwise logging out on any one browser (even
   * a different device entirely) would silently force the desktop app
   * through its whole re-pairing flow again. See ADR-0017.
   */
  async logout(
    request: Request,
    response: Response,
  ): Promise<{ message: string }> {
    const refreshToken = readCookie(request, REFRESH_TOKEN_COOKIE);

    if (refreshToken) {
      await this.refreshTokenService.revokeByValue(
        this.dataSource.manager,
        refreshToken,
      );
    }

    response.clearCookie(ACCESS_TOKEN_COOKIE, { path: '/' });
    response.clearCookie(REFRESH_TOKEN_COOKIE, { path: '/' });

    return { message: 'Logged out.' };
  }

  /**
   * The explicit "sign out everywhere" action: ends every web session the
   * user has — every refresh token, and every access token through the
   * session version, so other browsers are cut off immediately rather than
   * when their access token expires — plus every paired device (desktop
   * app, etc.), stopping whatever timer each revoked device had running.
   * Use when the account may be compromised or a device needs to be cut
   * off — ordinary `logout` no longer implies this (see ADR-0017). Every
   * browser trusted to skip the two-step login code asks for one again.
   * Ordinary `logout` keeps that trust: signing out and back in on your
   * own computer shouldn't need your phone.
   */
  async logoutEverywhere(
    request: Request,
    response: Response,
  ): Promise<{ message: string }> {
    const userId = await this.resolveSessionOwner(request);

    if (userId) {
      await this.endAllWebSessions(userId);
      await this.dataSource.transaction((manager) =>
        this.twoFactorService.forgetTrustedBrowsers(manager, userId),
      );
      await this.signOutAllDevices(userId);
    }

    clearSessionCookies(response);
    response.clearCookie(TRUSTED_BROWSER_COOKIE, { path: '/' });

    return { message: 'Logged out everywhere.' };
  }

  /**
   * Every refresh token revoked and every access token invalidated, so no
   * browser stays signed in. Paired devices are separate: callers that
   * mean to cut those off too call `signOutAllDevices`.
   */
  private async endAllWebSessions(userId: string): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      await this.refreshTokenService.revokeAll(manager, userId);
      await this.accessTokenService.endAllSessions(manager, userId);
    });
  }

  /**
   * Whose sessions this browser may end: the owner of a still-usable
   * refresh token, or failing that a still-valid access token. A revoked
   * or expired cookie identifies nobody.
   */
  private async resolveSessionOwner(request: Request): Promise<string | null> {
    const refreshToken = readCookie(request, REFRESH_TOKEN_COOKIE);
    if (refreshToken) {
      const owner = await this.refreshTokenService.findLiveOwner(
        this.dataSource.manager,
        refreshToken,
      );
      if (owner) return owner;
    }

    const accessToken = readCookie(request, ACCESS_TOKEN_COOKIE);
    return accessToken ? this.accessTokenService.verify(accessToken) : null;
  }

  async getProfile(userId: string): Promise<UserProfile> {
    const user = await this.users.findOneOrFail({ where: { id: userId } });
    return {
      id: user.id,
      email: user.email,
      name: user.name,
      firstName: user.firstName,
      lastName: user.lastName,
      avatarUrl: user.avatarUrl,
      timezone: user.timezone,
    };
  }

  async updateProfile(
    userId: string,
    dto: UpdateProfileDto,
  ): Promise<UserProfile> {
    const user = await this.users.findOneOrFail({ where: { id: userId } });

    const firstName = dto.firstName ?? user.firstName;
    const lastName = dto.lastName ?? user.lastName;

    await this.users.update(userId, {
      firstName,
      lastName,
      name: [firstName, lastName].filter(Boolean).join(' ') || null,
      ...(dto.avatarUrl !== undefined
        ? { avatarUrl: dto.avatarUrl === '' ? null : dto.avatarUrl }
        : {}),
      ...(dto.timezone !== undefined ? { timezone: dto.timezone } : {}),
    });

    return this.getProfile(userId);
  }

  /**
   * A user always has an organisation name available: `pendingOrganisationName`
   * before they've set their password (the org doesn't exist yet), or a real
   * Organisation via their Membership once they have. Callers pass whichever
   * of those they already have loaded to avoid a redundant query.
   */
  private async resolveOrganisationNameForUser(
    userId: string,
    pendingOrganisationName: string | null,
  ): Promise<string> {
    if (pendingOrganisationName) {
      return pendingOrganisationName;
    }

    const membership = await this.memberships.findOne({
      where: { userId },
      relations: { organisation: true },
    });

    return membership!.organisation.name;
  }

  /**
   * Resetting a password, or an explicit `logoutEverywhere`, is a
   * sign-out-*everywhere* action (ADR-0017, amending ADR-0009) — every
   * device the user was paired on gets signed out too. Ordinary `logout`
   * deliberately does *not* call this (ADR-0017). A revoked device can no
   * longer stop its own running timer, so this stops whatever's running in
   * each affected organisation, the same way idle auto-discard does,
   * rather than leaving it open forever (ADR-0006's one-running-timer
   * rule).
   */
  private async signOutAllDevices(userId: string): Promise<void> {
    const organisationIds =
      await this.deviceSessionService.revokeAllForUser(userId);

    for (const organisationId of organisationIds) {
      try {
        await this.timeEntriesService.stopAll(organisationId, userId);
      } catch (error) {
        if (!(error instanceof NotFoundException)) {
          throw error;
        }
      }
    }
  }

  private isUniqueViolation(error: unknown): boolean {
    return (
      error instanceof QueryFailedError &&
      (error.driverError as { code?: string } | undefined)?.code ===
        POSTGRES_UNIQUE_VIOLATION
    );
  }
}
