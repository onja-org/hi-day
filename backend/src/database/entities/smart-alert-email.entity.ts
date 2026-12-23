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
 * One morning alert email to one admin or manager. The sender claims the
 * row *before* sending — the unique key is what stops a second backend
 * instance, an overlapping run or a restart from sending it twice. A failed
 * send keeps its row (with `error`) and is not retried.
 */
@Entity({ name: 'smart_alert_emails' })
@Index('UQ_smart_alert_emails_membership_day', ['membershipId', 'dayKey'], {
  unique: true,
})
export class SmartAlertEmail {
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
    foreignKeyConstraintName: 'FK_smart_alert_emails_organisationId',
  })
  organisation: Organisation;

  /** Who it went to. */
  @Column()
  membershipId: string;

  @ManyToOne(() => Membership, {
    onDelete: 'CASCADE',
    onUpdate: 'CASCADE',
  })
  @JoinColumn({
    name: 'membershipId',
    foreignKeyConstraintName: 'FK_smart_alert_emails_membershipId',
  })
  membership: Membership;

  /** The day just ended that the email reports on, YYYY-MM-DD in the
   * Organisation's zone; a week-start morning adds last week to it. */
  @Column({ type: 'varchar', length: 10 })
  dayKey: string;

  /** Set once the mail provider accepted it. */
  @Column({ type: 'timestamptz', nullable: true })
  sentAt: Date | null;

  @Column({ type: 'text', nullable: true })
  error: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;
}
