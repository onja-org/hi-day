import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, LessThanOrEqual, Repository } from 'typeorm';
import { Membership } from '../../database/entities/membership.entity';
import { Organisation } from '../../database/entities/organisation.entity';
import { SmartAlertSettingsVersion } from '../../database/entities/smart-alert-settings.entity';
import { Team } from '../../database/entities/team.entity';
import { UpdateSmartAlertsDto } from '../dto/update-smart-alerts.dto';
import {
  referencedIds,
  settingsInEffect,
  SmartAlertSettings,
  withDefaults,
} from '../smart-alerts.util';

export interface SmartAlertsView {
  /** The latest saved settings, or all-off defaults. */
  settings: SmartAlertSettings;
  /** Without an Organisation-wide weekly target, weekly hours alerts can't
   * flag anyone; Settings says so and links to Work time limits. */
  hasExpectedWeeklyHours: boolean;
}

@Injectable()
export class SmartAlertsService {
  constructor(
    @InjectRepository(SmartAlertSettingsVersion)
    private readonly versions: Repository<SmartAlertSettingsVersion>,
    @InjectRepository(Organisation)
    private readonly organisations: Repository<Organisation>,
    @InjectRepository(Team)
    private readonly teams: Repository<Team>,
    @InjectRepository(Membership)
    private readonly memberships: Repository<Membership>,
  ) {}

  async getView(organisationId: string): Promise<SmartAlertsView> {
    const [latest, organisation] = await Promise.all([
      this.versions.findOne({
        where: { organisationId },
        order: { createdAt: 'DESC' },
      }),
      this.organisations.findOneOrFail({ where: { id: organisationId } }),
    ]);
    const { expectedWeeklyHours } = organisation.settings as {
      expectedWeeklyHours?: number | null;
    };
    return {
      settings: withDefaults(latest?.settings),
      hasExpectedWeeklyHours:
        expectedWeeklyHours !== null && expectedWeeklyHours !== undefined,
    };
  }

  /** Saves a new dated copy: alert changes apply from the next day or
   * week, people left out straight away. */
  async save(
    organisationId: string,
    userId: string,
    dto: UpdateSmartAlertsDto,
  ): Promise<SmartAlertsView> {
    const settings = withDefaults(dto);
    await this.assertBelongToOrganisation(organisationId, settings);
    await this.versions.insert({
      organisationId,
      settings,
      createdByUserId: userId,
    });
    return this.getView(organisationId);
  }

  /** The settings a day or week starting at `periodStart` is checked with —
   * plus the newest list of people left out (see `settingsInEffect`). */
  async settingsFor(
    organisationId: string,
    periodStart: Date,
  ): Promise<SmartAlertSettings> {
    const [inEffect, newest] = await Promise.all([
      this.versions.findOne({
        where: { organisationId, createdAt: LessThanOrEqual(periodStart) },
        order: { createdAt: 'DESC' },
      }),
      this.versions.findOne({
        where: { organisationId },
        order: { createdAt: 'DESC' },
      }),
    ]);
    return settingsInEffect(
      [inEffect, newest].filter((version) => version !== null),
      periodStart,
    );
  }

  /** Every chosen team and left-out person must be this Organisation's —
   * never trust ids from the request (cross-tenant data otherwise). */
  private async assertBelongToOrganisation(
    organisationId: string,
    settings: SmartAlertSettings,
  ): Promise<void> {
    const { teamIds, membershipIds } = referencedIds(settings);
    const [teamCount, membershipCount] = await Promise.all([
      teamIds.length === 0
        ? 0
        : this.teams.count({ where: { organisationId, id: In(teamIds) } }),
      membershipIds.length === 0
        ? 0
        : this.memberships.count({
            where: { organisationId, id: In(membershipIds) },
          }),
    ]);
    if (teamCount !== teamIds.length) {
      throw new BadRequestException('Unknown team.');
    }
    if (membershipCount !== membershipIds.length) {
      throw new BadRequestException('Unknown member.');
    }
  }
}
