import { Column, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm';

export const SANDBOX_SETTINGS_ROW = 1;

/**
 * One row: what the owner set while the installation runs. A null column means
 * the environment decides, so clearing a setting is writing null, not deleting.
 */
@Entity('sandbox_settings')
export class SandboxSettingsEntity {
  @PrimaryColumn({ type: 'smallint' })
  id: number;

  @Column({ type: 'boolean', nullable: true })
  acceptingClaims: boolean | null;

  @Column({ type: 'uuid', nullable: true })
  clusterId: string | null;

  @Column({ type: 'int', nullable: true })
  maxSlots: number | null;

  @Column({ type: 'text', nullable: true })
  trialRequestUrl: string | null;

  /** Only the token's sha256 is kept: the API compares, it never needs the value back. */
  @Column({ type: 'varchar', length: 64, nullable: true })
  trialRequestTokenHash: string | null;

  @Column({ type: 'uuid', nullable: true })
  updatedBy: string | null;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}
