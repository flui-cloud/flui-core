import { Column, Entity, PrimaryColumn } from 'typeorm';

/**
 * How the news that a problem is over reaches a person. `inbox`: only in the
 * Inbox. `email`: by email, as the problem did. `same`: on their devices too,
 * when the problem rang there.
 */
export const SOLVED_NEWS = ['email', 'inbox', 'same'] as const;
export type SolvedNews = (typeof SOLVED_NEWS)[number];
export const SOLVED_BY_DEFAULT: SolvedNews = 'inbox';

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
