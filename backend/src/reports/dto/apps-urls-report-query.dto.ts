import { Transform } from 'class-transformer';
import { IsArray, IsIn, IsOptional, IsUUID, Matches } from 'class-validator';

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** A repeated query key arrives as an array, a single one as a string. */
function toArray({ value }: { value: unknown }): unknown {
  if (value === undefined) return undefined;
  return Array.isArray(value) ? value : [value];
}

/**
 * Query string for the Apps & URLs report: a range of days on the
 * organisation's calendar, whose activity, and on "all" which members or
 * teams. The service checks the range's length.
 */
export class AppsUrlsReportQueryDto {
  @Matches(DATE_PATTERN, { message: 'from must be formatted as YYYY-MM-DD.' })
  from: string;

  @Matches(DATE_PATTERN, { message: 'to must be formatted as YYYY-MM-DD.' })
  to: string;

  @IsOptional()
  @IsIn(['me', 'all'])
  scope?: 'me' | 'all';

  @IsOptional()
  @Transform(toArray)
  @IsArray()
  @IsUUID('all', { each: true })
  memberIds?: string[];

  @IsOptional()
  @Transform(toArray)
  @IsArray()
  @IsUUID('all', { each: true })
  teamIds?: string[];
}
