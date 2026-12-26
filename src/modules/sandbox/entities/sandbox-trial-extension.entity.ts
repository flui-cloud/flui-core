import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';

/** One change an operator made to a trial's length, kept for the record. */
@Entity('sandbox_trial_extensions')
@Index('idx_sandbox_trial_extensions_trial', ['trialId'])
export class SandboxTrialExtensionEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'uuid' })
  trialId: string;

  @Column({ type: 'uuid', nullable: true })
  byUserId: string | null;

  @Column({ type: 'varchar', length: 16 })
  kind: 'extend' | 'end' | 'invite' | 'suspend' | 'resume';

  @Column({ type: 'int' })
  previousDays: number;

  @Column({ type: 'int' })
  newDays: number;

  @Column({ type: 'timestamptz', nullable: true })
  previousEndsAt: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  newEndsAt: Date | null;

  @Column({ type: 'text', nullable: true })
  note: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;
}
