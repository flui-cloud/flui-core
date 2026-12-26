import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

export enum SandboxTrialState {
  /** Asked while every space was taken; invited when one is free. */
  WAITLISTED = 'waitlisted',
  /** The operator invited an address nobody has signed in with yet. */
  INVITED = 'invited',
  /** Signed in, nothing deployed: the clock has not started. */
  WAITING = 'waiting',
  ACTIVE = 'active',
  /** Past its end: applications stopped, the area kept for the grace period. */
  ENDED = 'ended',
}

export enum SandboxTrialCohort {
  STANDARD = 'standard',
  EARLY = 'early',
}

/**
 * The trial belongs to the person, not to the area. An area is reaped when it
 * empties and handed out again at the next deploy; the trial keeps counting.
 *
 * The row outlives the account on purpose: whoever signs in again with the
 * same address finds the trial they already had, not a fresh one.
 */
@Entity('sandbox_trials')
@Index('uq_sandbox_trials_email_key', ['emailKey'], { unique: true })
@Index('uq_sandbox_trials_user', ['userId'], { unique: true })
@Index('uq_sandbox_trials_invite_code', ['inviteCodeHash'], { unique: true })
@Index('idx_sandbox_trials_state_ends', ['state', 'endsAt'])
export class SandboxTrialEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /** Lower-cased, without a `+tag`: the key one person's accounts share. */
  @Column({ type: 'varchar', length: 255, nullable: true })
  emailKey: string | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  email: string | null;

  @Column({ type: 'uuid', nullable: true })
  userId: string | null;

  @Column({ type: 'varchar', length: 16 })
  cohort: SandboxTrialCohort;

  /** Length in days; the end is fixed from it at the first deploy. */
  @Column({ type: 'int' })
  days: number;

  @Column({ type: 'varchar', length: 16 })
  state: SandboxTrialState;

  @Column({ type: 'uuid', nullable: true })
  invitedBy: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  invitedAt: Date | null;

  @Column({ type: 'varchar', length: 64, nullable: true, select: false })
  inviteCodeHash: string | null;

  @Column({ type: 'text', nullable: true })
  note: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  startedAt: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  endsAt: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  endedAt: Date | null;

  /** Reminder thresholds, in days before the end, already mailed. */
  @Column({ type: 'int', array: true, default: () => "'{}'" })
  remindersSent: number[];

  /** When the end-of-trial mail was delivered. */
  @Column({ type: 'timestamptz', nullable: true })
  endNoticeAt: Date | null;

  /** The applications the end stopped, started again by an extension. */
  @Column({ type: 'uuid', array: true, default: () => "'{}'" })
  stoppedAppIds: string[];

  /** Stopped by an operator: nothing runs and nothing can be deployed. */
  @Column({ type: 'timestamptz', nullable: true })
  suspendedAt: Date | null;

  /** Why, as the guest reads it. */
  @Column({ type: 'text', nullable: true })
  suspendedReason: string | null;

  /** When the space, the account and their data were confirmed gone. */
  @Column({ type: 'timestamptz', nullable: true })
  closedAt: Date | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}
