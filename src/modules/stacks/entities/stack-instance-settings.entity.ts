import { Column, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm';
import type { InstanceLimits } from '../core/instance-limits.core';

export const STACK_INSTANCE_SETTINGS_ROW = 1;

/** One row: the limits of this installation. A limit not in it has its default. */
@Entity('stack_instance_settings')
export class StackInstanceSettingsEntity {
  @PrimaryColumn({
    type: 'smallint',
    primaryKeyConstraintName: 'PK_stack_instance_settings',
  })
  id: number;

  @Column({ type: 'jsonb', default: {} })
  limits: Partial<InstanceLimits>;

  @Column({ type: 'uuid', nullable: true })
  updatedBy: string | null;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}
