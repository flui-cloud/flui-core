import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryColumn,
} from 'typeorm';
import type {
  KeptDestinationRow,
  KeptRecords,
} from '../utils/kept-destination.util';

/**
 * A storage Flui was told to forget, with what it takes to restore from it
 * again: the password of its backups, sealed as the destination had it, and
 * the list of them. The storage keys are not here. It has the id the
 * destination had and gives it back.
 */
@Entity('backup_kept_destinations')
@Index('idx_backup_kept_destinations_place', ['place'])
export class BackupKeptDestinationEntity {
  @PrimaryColumn({ type: 'uuid' })
  id: string;

  @Column({ type: 'uuid' })
  userId: string;

  @Column({ type: 'text' })
  place: string;

  @Column({ type: 'text', nullable: true })
  passphraseEncrypted: string | null;

  @Column({ type: 'jsonb' })
  destination: KeptDestinationRow;

  @Column({ type: 'jsonb' })
  records: KeptRecords;

  @CreateDateColumn({ type: 'timestamptz' })
  keptAt: Date;
}
