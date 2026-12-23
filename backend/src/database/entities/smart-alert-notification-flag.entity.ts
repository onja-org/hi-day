import { Column, Entity, JoinColumn, ManyToOne, PrimaryColumn } from 'typeorm';
import { SmartAlertFlag } from './smart-alert-flag.entity';
import { SmartAlertNotification } from './smart-alert-notification.entity';

/** The flags one bell notification carries — scoped, like the email, to
 * the people its reader can see. */
@Entity({ name: 'smart_alert_notification_flags' })
export class SmartAlertNotificationFlag {
  @PrimaryColumn('uuid')
  notificationId: string;

  @ManyToOne(() => SmartAlertNotification, {
    onDelete: 'CASCADE',
    onUpdate: 'CASCADE',
  })
  @JoinColumn({
    name: 'notificationId',
    foreignKeyConstraintName:
      'FK_smart_alert_notification_flags_notificationId',
  })
  notification: SmartAlertNotification;

  @PrimaryColumn('uuid')
  flagId: string;

  @ManyToOne(() => SmartAlertFlag, {
    onDelete: 'CASCADE',
    onUpdate: 'CASCADE',
  })
  @JoinColumn({
    name: 'flagId',
    foreignKeyConstraintName: 'FK_smart_alert_notification_flags_flagId',
  })
  flag: SmartAlertFlag;

  /** When the reader opened this person's activity from the notification,
   * so the list shows who they've already looked at. */
  @Column({ type: 'timestamptz', nullable: true })
  viewedAt: Date | null;

  /** Set when the reader deletes this person from their notification —
   * hidden from them only; the alert itself is kept. */
  @Column({ type: 'timestamptz', nullable: true })
  removedAt: Date | null;
}
