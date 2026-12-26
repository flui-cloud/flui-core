import { createHash } from 'node:crypto';
import { Column, Entity, PrimaryColumn } from 'typeorm';

export const identityHash = (idpUserId: string): string =>
  createHash('sha256').update(idpUserId).digest('hex');

/**
 * A guest whose account was deleted, by a fingerprint of its identity. A token
 * issued before the deletion outlives it by hours and would otherwise come back
 * as a new person.
 */
@Entity('sandbox_removed_guests')
export class SandboxRemovedGuestEntity {
  @PrimaryColumn({ type: 'varchar', length: 64 })
  idpUserHash: string;

  @Column({ type: 'timestamptz' })
  removedAt: Date;
}
