import { Column, Entity, PrimaryColumn } from 'typeorm';

/** One kind of news a person turned on or off for all their devices. */
@Entity('notification_topics')
export class NotificationTopicEntity {
  @PrimaryColumn({
    type: 'uuid',
    primaryKeyConstraintName: 'PK_notification_topics',
  })
  userId: string;

  @PrimaryColumn({
    type: 'varchar',
    length: 32,
    primaryKeyConstraintName: 'PK_notification_topics',
  })
  topic: string;

  @Column({ type: 'boolean' })
  on: boolean;
}
