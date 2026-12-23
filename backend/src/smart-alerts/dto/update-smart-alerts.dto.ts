import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsUUID,
  Max,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { ALERT_PERIODS, NON_WORK_MODES } from '../smart-alerts.util';
import type { AlertPeriods, NonWorkMode } from '../smart-alerts.util';

/** Generous caps, only so a request can't be unbounded. */
const MAX_TEAMS = 500;
const MAX_EXCLUDED = 5000;

/** A week, the longest a tolerance can usefully be. */
const MAX_TOLERANCE_MINUTES = 7 * 24 * 60;
const MINUTES_PER_DAY = 24 * 60;

/** `null` is everyone. A list must name at least one team: an empty one
 * would match nobody, which is what the on/off switch is for. */
function TeamScope(): PropertyDecorator {
  return (target, key) => {
    ValidateIf((_, value: unknown) => value !== null)(target, key);
    IsArray()(target, key);
    ArrayMinSize(1)(target, key);
    ArrayMaxSize(MAX_TEAMS)(target, key);
    IsUUID('all', { each: true })(target, key);
  };
}

export class HoursAlertDto {
  @IsBoolean()
  enabled: boolean;

  @IsIn(ALERT_PERIODS)
  periods: AlertPeriods;

  @IsInt()
  @Min(1)
  @Max(MAX_TOLERANCE_MINUTES)
  toleranceMinutes: number;

  @TeamScope()
  teamIds: string[] | null;
}

export class NonWorkAlertDto {
  @IsBoolean()
  enabled: boolean;

  @IsIn(NON_WORK_MODES)
  mode: NonWorkMode;

  @IsInt()
  @Min(1)
  @Max(MINUTES_PER_DAY)
  minutes: number;

  @IsInt()
  @Min(1)
  @Max(100)
  percent: number;

  @TeamScope()
  teamIds: string[] | null;
}

/** The whole set of smart alert settings; a save replaces them all. */
export class UpdateSmartAlertsDto {
  @ValidateNested()
  @Type(() => HoursAlertDto)
  underHours: HoursAlertDto;

  @ValidateNested()
  @Type(() => HoursAlertDto)
  overHours: HoursAlertDto;

  @ValidateNested()
  @Type(() => NonWorkAlertDto)
  nonWork: NonWorkAlertDto;

  @IsArray()
  @ArrayMaxSize(MAX_EXCLUDED)
  @IsUUID('all', { each: true })
  excludedMembershipIds: string[];
}
