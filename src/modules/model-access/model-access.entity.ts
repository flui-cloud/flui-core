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
import { ApplicationEntity } from '../applications/entities/application.entity';
import type { AccessVariables } from './model-access.core';

export type ModelAccessState = 'waiting' | 'ready' | 'failed';

/** Which models an application may use, how much, and the key it does it with. */
@Entity('model_accesses')
@Index('UQ_model_accesses_application', ['applicationId'], { unique: true })
@Index('IDX_model_accesses_cluster', ['clusterId'])
export class ModelAccessEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column('uuid')
  applicationId: string;

  @ManyToOne(() => ApplicationEntity, { onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'applicationId',
    foreignKeyConstraintName: 'FK_model_accesses_application',
  })
  application?: ApplicationEntity;

  @Column('uuid')
  clusterId: string;

  @Column({ type: 'jsonb' })
  models: string[];

  @Column({ type: 'integer', nullable: true })
  requestsPerMinute: number | null;

  @Column({
    type: 'bigint',
    nullable: true,
    transformer: {
      to: (value: number | null) => value,
      from: (value: string | null) => (value === null ? null : Number(value)),
    },
  })
  tokensPerMonth: number | null;

  @Column({ type: 'jsonb' })
  variables: AccessVariables;

  @Column({ type: 'text' })
  encryptedKey: string;

  @Column({ type: 'varchar', length: 16, default: 'waiting' })
  state: ModelAccessState;

  @Column({ type: 'text', nullable: true })
  reason: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}
