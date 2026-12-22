import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';
import type { CheckPeriod } from '../../smart-alerts/hours-check.util';
import { Organisation } from './organisation.entity';

/**
 * A finished check of one Organisation's day or week, so later runs skip
 * it rather than adding everyone's hours up again every ten minutes.
 */
@Entity({ name: 'smart_alert_checks' })
@Index(
  'UQ_smart_alert_checks_organisation_kind_period',
  ['organisationId', 'kind', 'period', 'periodStart'],
  { unique: true },
)
export class SmartAlertCheck {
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
    foreignKeyConstraintName: 'FK_smart_alert_checks_organisationId',
  })
  organisation: Organisation;

  /** Which check: `hours` for now, `non_work` next. */
  @Column({ type: 'varchar', length: 20 })
  kind: string;

  @Column({ type: 'varchar', length: 10 })
  period: CheckPeriod;

  /** First day of the period, YYYY-MM-DD in the Organisation's zone. */
  @Column({ type: 'varchar', length: 10 })
  periodStart: string;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;
}
