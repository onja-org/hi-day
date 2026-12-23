import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';
import { Membership } from './membership.entity';
import { Organisation } from './organisation.entity';

/**
 * One morning's smart alerts in an admin's or manager's notification bell —
 * the in-app twin of the alert email, kept whether or not they stopped the
 * email. One per person per morning, however often the job runs.
 */
@Entity({ name: 'smart_alert_notifications' })
@Index(
  'UQ_smart_alert_notifications_membership_day',
  ['membershipId', 'dayKey'],
  { unique: true },
)
export class SmartAlertNotification {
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
    foreignKeyConstraintName: 'FK_smart_alert_notifications_organisationId',
  })
  organisation: Organisation;

  /** Whose bell it is in. */
  @Column()
  membershipId: string;

  @ManyToOne(() => Membership, {
    onDelete: 'CASCADE',
    onUpdate: 'CASCADE',
  })
  @JoinColumn({
    name: 'membershipId',
    foreignKeyConstraintName: 'FK_smart_alert_notifications_membershipId',
  })
  membership: Membership;

  /** The day just ended it reports on, YYYY-MM-DD in the Organisation's
   * zone; a week-start morning adds last week to it. */
  @Column({ type: 'varchar', length: 10 })
  dayKey: string;

  /** `null` until they open it. */
  @Column({ type: 'timestamptz', nullable: true })
  readAt: Date | null;

  /** Set when they clear their notifications: hidden from the bell, but
   * kept, so the morning job doesn't add it back and email links still
   * open it. */
  @Column({ type: 'timestamptz', nullable: true })
  clearedAt: Date | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;
}
