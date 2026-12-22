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
import { Device } from './device.entity';
import { Membership } from './membership.entity';
import { Organisation } from './organisation.entity';
import { Project } from './project.entity';
import { Task } from './task.entity';
import { TimeEntrySource } from './time-entry-source.enum';
import { TimeEntryType } from './time-entry-type.enum';

/**
 * A single start/stop timer run, attributed to the org Membership it
 * belongs to — never `ProjectMembership` (that's `SET NULL` on removal,
 * fine for a Task assignee, destructive here since it would erase whose
 * hours these were). `endedAt IS NULL` means the timer is currently
 * running; the database enforces at most one such row per Membership (see
 * the partial unique index in the migration that creates this table) so
 * "one active timer per person" is structural, not just app-enforced.
 *
 * `startedAt`/`endedAt` are `timestamptz`, unlike this codebase's usual
 * `timestamp` (no time zone) columns — a deliberate divergence, since these
 * two are the ones the epic requires to be an unambiguous instant (payroll
 * and reporting read them), where the rest of the schema's `timestamp`
 * columns are just audit noise (createdAt/updatedAt).
 */
@Entity({ name: 'time_entries' })
export class TimeEntry {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column()
  organisationId: string;

  @ManyToOne(() => Organisation, {
    onDelete: 'RESTRICT',
    onUpdate: 'CASCADE',
  })
  @JoinColumn({ name: 'organisationId' })
  organisation: Organisation;

  @Column()
  @Index()
  membershipId: string;

  @ManyToOne(() => Membership, {
    onDelete: 'RESTRICT',
    onUpdate: 'CASCADE',
  })
  @JoinColumn({ name: 'membershipId' })
  membership: Membership;

  /** `null` when the Organisation doesn't track time against Projects. */
  @Column({ type: 'uuid', nullable: true })
  projectId: string | null;

  @ManyToOne(() => Project, {
    onDelete: 'RESTRICT',
    onUpdate: 'CASCADE',
  })
  @JoinColumn({ name: 'projectId' })
  project: Project | null;

  @Column({ type: 'uuid', nullable: true })
  taskId: string | null;

  @ManyToOne(() => Task, {
    onDelete: 'RESTRICT',
    onUpdate: 'CASCADE',
  })
  @JoinColumn({ name: 'taskId' })
  task: Task | null;

  @Column({ type: 'timestamptz', precision: 3 })
  startedAt: Date;

  @Column({ type: 'timestamptz', precision: 3, nullable: true })
  endedAt: Date | null;

  @Column({ type: 'enum', enum: TimeEntrySource, enumName: 'TimeEntrySource' })
  source: TimeEntrySource;

  /**
   * What kind of time this is — see `TimeEntryType`. Separate from `source`:
   * an entry tracked by the agent can still be idle or resumed, and the two
   * answer different questions.
   */
  @Column({
    type: 'enum',
    enum: TimeEntryType,
    enumName: 'TimeEntryType',
    default: TimeEntryType.NORMAL,
  })
  type: TimeEntryType;

  /**
   * Seconds at the start of this entry the person was idle for and chose to
   * keep (see `TimeEntryType.RESUMED`). Always the opening slice and never
   * more than one, since answering the prompt ends the previous entry and
   * starts this one back where input stopped. `null` is "none was folded
   * in", not zero seconds of it.
   */
  @Column({ type: 'integer', nullable: true })
  idleSeconds: number | null;

  @Column({ type: 'uuid', nullable: true })
  deviceId: string | null;

  @ManyToOne(() => Device, {
    onDelete: 'RESTRICT',
    onUpdate: 'CASCADE',
  })
  @JoinColumn({ name: 'deviceId' })
  device: Device | null;

  /**
   * True when this entry was closed by the abandoned-timer sweeper rather
   * than by anyone stopping it — the server giving up on a client it had
   * not heard from, and dating the end at the last heartbeat because that
   * is the last moment it knows the person was there.
   *
   * It is a guess, and it exists to be overruled. A Device that was simply
   * offline kept working past that point, and when it reconnects and
   * reports the real stop the entry is extended to it (see
   * `TimeEntriesService.stop`) — otherwise every offline stretch longer
   * than the 30-minute grace would be silently truncated to its first
   * half hour. Never set on an entry a person actually stopped, so a real
   * stop can never be reopened this way.
   */
  @Column({ type: 'boolean', default: false })
  closedAsAbandoned: boolean;

  /**
   * The agent's own id for the start that created this entry, and for the
   * stop that ended it — echoed back so a replay can be recognised rather
   * than acted on twice. A device that was offline replays queued starts
   * and stops on reconnect, and a connection that drops after the server
   * committed but before the agent read the response leaves it unable to
   * tell "accepted" from "never arrived"; without these it would send
   * again, and hours would be duplicated onto a payslip. Null for the web
   * and for any agent too old to send one.
   *
   * Two columns, not one: an entry is closed by a different operation from
   * the one that opened it, and either can be the one replayed.
   */
  @Column({ type: 'uuid', nullable: true })
  startOperationId: string | null;

  @Column({ type: 'uuid', nullable: true })
  stopOperationId: string | null;

  /**
   * The last moment the client holding this running entry was heard from.
   * Only set for a web timer, which has no Device to heartbeat for it: the
   * browser's poll of `/time-entries/current` stamps it, and the hourly
   * closer ends an entry whose stamp has gone stale. A Device's entry reads
   * `Device.lastSeenAt` instead.
   */
  @Column({ type: 'timestamptz', precision: 3, nullable: true })
  lastSeenAt: Date | null;

  /**
   * How long after the time it claims the server first heard of this
   * entry's time: a Device start dated well in the past, or a stop that
   * extended an entry the sweeper had closed. `null` when the server heard
   * in good time. See `TimeEntriesService.lateReportSeconds`.
   *
   * Offline tracking is supported (ADR-0025), so a late report is usually
   * an honest laptop on a train. But a Device's times are client-chosen,
   * and anyone holding its token can send any start up to 30 days back.
   * That can't be refused without refusing real offline hours, so it is
   * shown instead: the timesheet tags these entries for an admin to look
   * at. Carried onto the pieces of a split, cut or merge so editing an
   * entry never clears it.
   */
  @Column({ type: 'integer', nullable: true })
  reportedLateSeconds: number | null;

  /**
   * Why Hi Day ended this entry, when the person did not: idle, sleep, a
   * work-time limit… (see `STOP_REASONS`). Null when the person stopped
   * it. Follows the entry's end through a split, cut or merge, so only the
   * piece that really ended that way carries it.
   */
  @Column({ type: 'varchar', length: 40, nullable: true })
  stopReason: string | null;

  /**
   * Where the phone was when this entry's timer was started (ADR-0042):
   * only for a Device's start, only while the Organisation has location
   * tracking on, and only when the phone could get a fix. `startJobSiteName`
   * is the Job site it fell in, copied at the time. All null otherwise.
   *
   * Belongs to the piece of the entry that begins at the tapped start:
   * a split or a cut never copies it onto a new piece.
   */
  @Column({ type: 'double precision', nullable: true })
  startLatitude: number | null;

  @Column({ type: 'double precision', nullable: true })
  startLongitude: number | null;

  @Column({ type: 'integer', nullable: true })
  startAccuracyMeters: number | null;

  @Column({ type: 'varchar', length: 100, nullable: true })
  startJobSiteName: string | null;

  /**
   * Where the phone was when the timer was stopped — the same rules as the
   * start's. Moves with the tapped stop: onto the last day of an entry
   * that ran past midnight, and onto the later piece of a split or a cut.
   */
  @Column({ type: 'double precision', nullable: true })
  stopLatitude: number | null;

  @Column({ type: 'double precision', nullable: true })
  stopLongitude: number | null;

  @Column({ type: 'integer', nullable: true })
  stopAccuracyMeters: number | null;

  @Column({ type: 'varchar', length: 100, nullable: true })
  stopJobSiteName: string | null;

  @CreateDateColumn({ precision: 3 })
  createdAt: Date;

  @UpdateDateColumn({ precision: 3 })
  updatedAt: Date;
}
