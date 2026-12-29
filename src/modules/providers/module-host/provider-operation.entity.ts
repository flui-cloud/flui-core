import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryColumn,
  UpdateDateColumn,
} from 'typeorm';

/** Where an operation at a provider stands, so another copy of Flui can go on. */
@Entity('provider_operations')
export class ProviderOperationEntity {
  @PrimaryColumn({ type: 'varchar', length: 200 })
  key: string;

  @PrimaryColumn({ type: 'varchar', length: 64 })
  method: string;

  @Column({ type: 'varchar', length: 32 })
  provider: string;

  @Column({ type: 'varchar', length: 16 })
  state: string;

  @Column({ type: 'integer' })
  step: number;

  @Column({ type: 'integer' })
  attempt: number;

  @Column({ type: 'uuid', nullable: true })
  driver?: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  drivenUntil?: Date | null;

  @Column({ type: 'text' })
  recordSealed: string;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}
