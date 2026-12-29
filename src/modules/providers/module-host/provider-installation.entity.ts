import { Column, Entity, PrimaryColumn } from 'typeorm';

export const PROVIDER_INSTALLATION_ROW = 'instance';

/** The name this installation puts on what it makes at a provider. One row. */
@Entity('provider_installation')
export class ProviderInstallationEntity {
  @PrimaryColumn({ type: 'varchar', length: 16 })
  id: string;

  @Column({ type: 'uuid' })
  installation: string;
}
