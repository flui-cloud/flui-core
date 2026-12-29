import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
  Unique,
} from 'typeorm';

export const NOTIFY_LEVELS = ['all', 'important', 'nothing'] as const;
export type NotifyLevel = (typeof NOTIFY_LEVELS)[number];

/**
 * What one person wants to hear about one application, or about everything in
 * one project. The application's own choice wins. The Inbox keeps it all.
 */
@Entity('notification_choices')
@Unique('UQ_notification_choices_application', ['userId', 'applicationId'])
@Unique('UQ_notification_choices_project', ['userId', 'projectId'])
export class NotificationChoiceEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'uuid' })
  userId: string;

  @Column({ type: 'uuid', nullable: true })
  applicationId: string | null;

  @Column({ type: 'uuid', nullable: true })
  projectId: string | null;

  @Column({ type: 'varchar', length: 10 })
  level: NotifyLevel;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;
}
