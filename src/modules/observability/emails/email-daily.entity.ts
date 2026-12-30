import { Entity, PrimaryColumn } from 'typeorm';

/**
 * One kind of news a person reads once a day. Not a mark on what is turned off:
 * a version of Flui that has no daily email sends it at once, and loses nothing.
 */
@Entity('email_daily')
export class EmailDailyEntity {
  @PrimaryColumn({ type: 'uuid', primaryKeyConstraintName: 'PK_email_daily' })
  userId: string;

  @PrimaryColumn({
    type: 'varchar',
    length: 32,
    primaryKeyConstraintName: 'PK_email_daily',
  })
  topic: string;
}
