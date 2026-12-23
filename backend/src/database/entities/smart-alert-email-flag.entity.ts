import { Entity, JoinColumn, ManyToOne, PrimaryColumn } from 'typeorm';
import { SmartAlertEmail } from './smart-alert-email.entity';
import { SmartAlertFlag } from './smart-alert-flag.entity';

/**
 * Who was told about which flag: one row per flag per alert email it went
 * out in. With the flag (who, why, which day or week) this is the record a
 * Slack or in-app version can be built on.
 */
@Entity({ name: 'smart_alert_email_flags' })
export class SmartAlertEmailFlag {
  @PrimaryColumn('uuid')
  emailId: string;

  @ManyToOne(() => SmartAlertEmail, {
    onDelete: 'CASCADE',
    onUpdate: 'CASCADE',
  })
  @JoinColumn({
    name: 'emailId',
    foreignKeyConstraintName: 'FK_smart_alert_email_flags_emailId',
  })
  email: SmartAlertEmail;

  @PrimaryColumn('uuid')
  flagId: string;

  @ManyToOne(() => SmartAlertFlag, {
    onDelete: 'CASCADE',
    onUpdate: 'CASCADE',
  })
  @JoinColumn({
    name: 'flagId',
    foreignKeyConstraintName: 'FK_smart_alert_email_flags_flagId',
  })
  flag: SmartAlertFlag;
}
