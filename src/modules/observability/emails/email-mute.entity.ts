import { CreateDateColumn, Entity, PrimaryColumn } from 'typeorm';

/** One kind of email one person turned off. The Inbox keeps it all. */
@Entity('email_mutes')
export class EmailMuteEntity {
  @PrimaryColumn({ type: 'uuid', primaryKeyConstraintName: 'PK_email_mutes' })
  userId: string;

  @PrimaryColumn({
    type: 'varchar',
    length: 32,
    primaryKeyConstraintName: 'PK_email_mutes',
  })
  topic: string;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;
}
