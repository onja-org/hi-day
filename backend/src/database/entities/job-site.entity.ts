import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import { Organisation } from './organisation.entity';

/**
 * A place an Organisation's people work at — an office, a client's
 * premises, a building site — as a circle on the map (ADR-0042).
 *
 * Phones use them for arrival and departure reminders, and a location
 * stamp that falls inside one is labelled with its name. The name is
 * *copied* onto the Time entry, so nothing references these rows: renaming
 * or deleting a site never rewrites where somebody's past time was.
 */
@Entity({ name: 'job_sites' })
@Index('IDX_job_sites_organisationId', ['organisationId'])
export class JobSite {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column()
  organisationId: string;

  @ManyToOne(() => Organisation, {
    onDelete: 'RESTRICT',
    onUpdate: 'CASCADE',
  })
  @JoinColumn({
    name: 'organisationId',
    foreignKeyConstraintName: 'FK_job_sites_organisationId',
  })
  organisation: Organisation;

  @Column({ type: 'varchar', length: 100 })
  name: string;

  @Column({ type: 'double precision' })
  latitude: number;

  @Column({ type: 'double precision' })
  longitude: number;

  @Column({ type: 'integer' })
  radiusMeters: number;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}
