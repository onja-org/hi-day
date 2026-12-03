import { Transform } from 'class-transformer';
import {
  IsInt,
  IsLatitude,
  IsLongitude,
  IsNotEmpty,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import {
  JOB_SITE_MAX_RADIUS_METERS,
  JOB_SITE_MIN_RADIUS_METERS,
  JOB_SITE_NAME_MAX_LENGTH,
} from '../location-tracking';

/** Adding or changing one Job site. An admin sends every field either way. */
export class UpsertJobSiteDto {
  /** Trimmed before validation so "  " is rejected as empty, not stored. */
  @Transform(({ value }: { value: unknown }): unknown =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @IsNotEmpty()
  @MaxLength(JOB_SITE_NAME_MAX_LENGTH)
  name: string;

  @IsLatitude()
  latitude: number;

  @IsLongitude()
  longitude: number;

  @IsInt()
  @Min(JOB_SITE_MIN_RADIUS_METERS)
  @Max(JOB_SITE_MAX_RADIUS_METERS)
  radiusMeters: number;
}
