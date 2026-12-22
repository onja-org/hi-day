import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';
import type { SmartAlertSettings } from '../../smart-alerts/smart-alerts.util';
import { Organisation } from './organisation.entity';

/**
 * One saved copy of an Organisation's smart alert settings. Rows are only
 * ever added, never updated: a day or week is checked with the copy saved
 * before it began, so an admin's change waits for the next period (see
 * `settingsInEffect`). The latest row is what Settings shows.
 */
@Entity({ name: 'smart_alert_settings' })
@Index('IDX_smart_alert_settings_organisationId_createdAt', [
  'organisationId',
  'createdAt',
])
export class SmartAlertSettingsVersion {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column()
  organisationId: string;

  @ManyToOne(() => Organisation, {
    onDelete: 'CASCADE',
    onUpdate: 'CASCADE',
  })
  @JoinColumn({
    name: 'organisationId',
    foreignKeyConstraintName: 'FK_smart_alert_settings_organisationId',
  })
  organisation: Organisation;

  @Column({ type: 'jsonb' })
  settings: SmartAlertSettings;

  /** The admin who saved it. Kept as a plain id so it outlives the user. */
  @Column({ type: 'uuid', nullable: true })
  createdByUserId: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;
}
