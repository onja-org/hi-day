import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate, ValidationError } from 'class-validator';
import { DEFAULT_SMART_ALERT_SETTINGS } from '../../smart-alerts.util';
import { UpdateSmartAlertsDto } from '../update-smart-alerts.dto';

const TEAM_ID = '3f2b8c1e-5d4a-4b6e-9c7d-1a2b3c4d5e6f';

/** Dotted paths of every failing property, e.g. `nonWork.percent`. */
function paths(errors: ValidationError[], prefix = ''): string[] {
  return errors.flatMap((error) => {
    const path = `${prefix}${error.property}`;
    return error.children?.length ? paths(error.children, `${path}.`) : [path];
  });
}

async function errorsFor(payload: unknown): Promise<string[]> {
  return paths(await validate(plainToInstance(UpdateSmartAlertsDto, payload)));
}

describe('UpdateSmartAlertsDto', () => {
  it('accepts the defaults', async () => {
    await expect(errorsFor(DEFAULT_SMART_ALERT_SETTINGS)).resolves.toEqual([]);
  });

  it('accepts an alert limited to chosen teams', async () => {
    await expect(
      errorsFor({
        ...DEFAULT_SMART_ALERT_SETTINGS,
        overHours: {
          ...DEFAULT_SMART_ALERT_SETTINGS.overHours,
          enabled: true,
          periods: 'both',
          teamIds: [TEAM_ID],
        },
      }),
    ).resolves.toEqual([]);
  });

  it('refuses an empty team list, which would match nobody', async () => {
    await expect(
      errorsFor({
        ...DEFAULT_SMART_ALERT_SETTINGS,
        underHours: { ...DEFAULT_SMART_ALERT_SETTINGS.underHours, teamIds: [] },
      }),
    ).resolves.toEqual(['underHours.teamIds']);
  });

  it('refuses limits out of range', async () => {
    await expect(
      errorsFor({
        ...DEFAULT_SMART_ALERT_SETTINGS,
        underHours: {
          ...DEFAULT_SMART_ALERT_SETTINGS.underHours,
          toleranceMinutes: 0,
        },
        nonWork: {
          ...DEFAULT_SMART_ALERT_SETTINGS.nonWork,
          percent: 101,
          minutes: 24 * 60 + 1,
        },
      }),
    ).resolves.toEqual([
      'underHours.toleranceMinutes',
      'nonWork.minutes',
      'nonWork.percent',
    ]);
  });

  it('refuses unknown choices', async () => {
    await expect(
      errorsFor({
        ...DEFAULT_SMART_ALERT_SETTINGS,
        overHours: {
          ...DEFAULT_SMART_ALERT_SETTINGS.overHours,
          periods: 'monthly',
        },
        nonWork: { ...DEFAULT_SMART_ALERT_SETTINGS.nonWork, mode: 'hours' },
        excludedMembershipIds: ['not-a-uuid'],
      }),
    ).resolves.toEqual([
      'overHours.periods',
      'nonWork.mode',
      'excludedMembershipIds',
    ]);
  });
});
