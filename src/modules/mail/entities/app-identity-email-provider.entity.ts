import { Column, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm';
import { IdentityEmailReason } from './identity-email-provider.entity';

export type AppIdentityEmailReason =
  | IdentityEmailReason
  | 'unmanaged'
  | 'disabled';

/**
 * The HTTP email provider Flui keeps at an identity install from the catalog,
 * one row per install, each with the signing key that install issued. Kept
 * apart from the system row so nothing a tenant does can reach it.
 */
@Entity('app_identity_email_provider')
export class AppIdentityEmailProviderEntity {
  @PrimaryColumn({ type: 'uuid' })
  installId: string;

  @Column({ type: 'varchar', length: 64, nullable: true })
  providerId: string | null;

  @Column({ type: 'varchar', length: 2048, nullable: true })
  endpoint: string | null;

  @Column({ type: 'text', nullable: true })
  encryptedSigningKey: string | null;

  @Column({ type: 'boolean', default: false })
  active: boolean;

  @Column({ type: 'varchar', length: 64, nullable: true })
  reason: AppIdentityEmailReason | null;

  @Column({ type: 'timestamptz', nullable: true })
  lastSyncAt: Date | null;

  @Column({ type: 'text', nullable: true })
  lastSyncError: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  lastDeliveryAt: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  lastErrorAt: Date | null;

  @Column({ type: 'text', nullable: true })
  lastError: string | null;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}
