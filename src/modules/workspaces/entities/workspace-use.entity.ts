import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  Unique,
} from 'typeorm';
import type { UseKind } from '../workspaces.core';
import { WorkspaceEntity } from './workspace.entity';

/**
 * Something that needs the Workspace on. Whoever made it takes away only its
 * own, and one nobody renews stops counting by itself.
 */
@Entity('workspace_uses')
@Unique('UQ_workspace_uses_ref', ['workspaceId', 'kind', 'ref'])
@Index('IDX_workspace_uses_until', ['workspaceId', 'until'])
export class WorkspaceUseEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'uuid' })
  workspaceId: string;

  @ManyToOne(() => WorkspaceEntity, { onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'workspaceId',
    foreignKeyConstraintName: 'FK_workspace_uses_workspace',
  })
  workspace?: WorkspaceEntity;

  @Column({ type: 'varchar', length: 16 })
  kind: UseKind;

  @Column({ type: 'varchar', length: 100 })
  ref: string;

  @Column({ type: 'timestamptz' })
  until: Date;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;
}
