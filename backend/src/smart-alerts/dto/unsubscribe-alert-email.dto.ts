import { IsString, MaxLength } from 'class-validator';

export class UnsubscribeAlertEmailDto {
  @IsString()
  @MaxLength(200)
  token: string;
}
