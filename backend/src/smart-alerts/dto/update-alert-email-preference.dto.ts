import { IsBoolean } from 'class-validator';

/** An admin or manager switching their own alert email on or off. */
export class UpdateAlertEmailPreferenceDto {
  @IsBoolean()
  enabled: boolean;
}
