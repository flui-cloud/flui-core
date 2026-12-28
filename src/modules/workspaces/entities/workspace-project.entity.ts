import {
  CreateDateColumn,
  Entity,
  JoinColumn,
  ManyToOne,
  PrimaryColumn,
} from 'typeorm';
import { ProjectEntity } from '../../projects/entities/project.entity';
import { WorkspaceEntity } from './workspace.entity';

/** A project its owner let a Workspace reach. */
@Entity('workspace_projects')
export class WorkspaceProjectEntity {
  @PrimaryColumn({ type: 'uuid' })
  workspaceId: string;

  @PrimaryColumn({ type: 'uuid' })
  projectId: string;

  @ManyToOne(() => WorkspaceEntity, { onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'workspaceId',
    foreignKeyConstraintName: 'FK_workspace_projects_workspace',
  })
  workspace?: WorkspaceEntity;

  @ManyToOne(() => ProjectEntity, { onDelete: 'CASCADE' })
  @JoinColumn({
    name: 'projectId',
    foreignKeyConstraintName: 'FK_workspace_projects_project',
  })
  project?: ProjectEntity;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;
}
