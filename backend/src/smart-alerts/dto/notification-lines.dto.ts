import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsUUID,
} from 'class-validator';

/** Some of the people in one notification. */
export class NotificationLinesDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(1000)
  @IsUUID('all', { each: true })
  flagIds: string[];
}

/** Marking some of them read or unread. */
export class MarkNotificationLinesDto extends NotificationLinesDto {
  @IsBoolean()
  read: boolean;
}
