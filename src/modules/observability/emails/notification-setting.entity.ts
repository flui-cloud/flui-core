import { Column, Entity, PrimaryColumn } from 'typeorm';

/**
 * How the news that a problem is over reaches a person. `email`: by email, as
 * the problem did. `inbox`: only in the Inbox. `same`: on their devices too,
 * when the problem rang there.
 */
export const SOLVED_NEWS = ['email', 'inbox', 'same'] as const;
export type SolvedNews = (typeof SOLVED_NEWS)[number];

/** What one person set for all their notifications. No row is the default. */
@Entity('notification_settings')
export class NotificationSettingEntity {
  @PrimaryColumn({
    type: 'uuid',
    primaryKeyConstraintName: 'PK_notification_settings',
  })
  userId: string;

  @Column({ type: 'varchar', length: 10 })
  solved: SolvedNews;
}
