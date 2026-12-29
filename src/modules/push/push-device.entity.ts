import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';

/**
 * A browser that asked to be told. It belongs to one sign-in: when that ends,
 * for whatever reason, nothing more is sent to it.
 */
@Entity('push_devices')
export class PushDeviceEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index()
  @Column({ type: 'uuid' })
  userId: string;

  @Column({ type: 'uuid', unique: true })
  sessionId: string;

  /** The same browser signed in as someone else takes the row over. */
  @Column({ type: 'varchar', length: 64, unique: true })
  endpointHash: string;

  @Column({ type: 'text' })
  targetSealed: string;

  /** Finished work too, not only what waits for an answer or went wrong. */
  @Column({ type: 'boolean', default: false })
  everything: boolean;

  /** What it is about shows on the screen, locked or not; false says only that there is something. */
  @Column({ type: 'boolean', default: true })
  names: boolean;

  /**
   * The address stopped working. The person still wants to be told, so the page
   * registers a new one the next time it opens.
   */
  @Column({ type: 'timestamptz', nullable: true })
  goneAt?: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  windowStart?: Date | null;

  @Column({ type: 'integer', default: 0 })
  windowCount: number;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;
}
