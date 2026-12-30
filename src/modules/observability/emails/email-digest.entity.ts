import { Column, CreateDateColumn, Entity, PrimaryColumn } from 'typeorm';

/** One alert that waits for the daily email of one person. */
@Entity('email_digest')
export class EmailDigestEntity {
  @PrimaryColumn({ type: 'uuid', primaryKeyConstraintName: 'PK_email_digest' })
  userId: string;

  @PrimaryColumn({ type: 'uuid', primaryKeyConstraintName: 'PK_email_digest' })
  alertEventId: string;

  @Column({ type: 'varchar', length: 32 })
  topic: string;

  /** It is about something of theirs, not about the installation they run. */
  @Column({ type: 'boolean' })
  own: boolean;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;
}
