import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';
import type {
  CheckPeriod,
  SmartAlertKind,
} from '../../smart-alerts/hours-check.util';
import type { NonWorkFlagDetails } from '../../smart-alerts/non-work-check.util';
import { Membership } from './membership.entity';
import { Organisation } from './organisation.entity';

/**
 * One person flagged by one smart alert for one day or week — what the
 * morning alert email lists. The unique key is what keeps a person to one
 * flag per alert per period, however often the check runs.
 */
@Entity({ name: 'smart_alert_flags' })
@Index(
  'UQ_smart_alert_flags_membership_alert_period',
  ['membershipId', 'alert', 'period', 'periodStart'],
  { unique: true },
)
@Index('IDX_smart_alert_flags_organisationId_periodStart', [
  'organisationId',
  'periodStart',
])
export class SmartAlertFlag {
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
    foreignKeyConstraintName: 'FK_smart_alert_flags_organisationId',
  })
  organisation: Organisation;

  @Column()
  membershipId: string;

  @ManyToOne(() => Membership, {
    onDelete: 'CASCADE',
    onUpdate: 'CASCADE',
  })
  @JoinColumn({
    name: 'membershipId',
    foreignKeyConstraintName: 'FK_smart_alert_flags_membershipId',
  })
  membership: Membership;

  @Column({ type: 'varchar', length: 20 })
  alert: SmartAlertKind;

  @Column({ type: 'varchar', length: 10 })
  period: CheckPeriod;

  /** First day of the period, YYYY-MM-DD in the Organisation's zone. */
  @Column({ type: 'varchar', length: 10 })
  periodStart: string;

  /** Hours alerts: what they were expected to work over the period;
   * `null` for a non-work flag. */
  @Column({ type: 'integer', nullable: true })
  expectedSeconds: number | null;

  /** Hours alerts: what they worked, counted the way reports count it;
   * `null` for a non-work flag. */
  @Column({ type: 'integer', nullable: true })
  workedSeconds: number | null;

  /** Non-work flags: the non-work time, the day's app and site time, and
   * the top non-work apps and websites. `null` for an hours flag. */
  @Column({ type: 'jsonb', nullable: true })
  details: NonWorkFlagDetails | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;
}
