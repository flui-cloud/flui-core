import { Column, Entity, PrimaryColumn } from 'typeorm';

/**
 * When somebody last asked to measure a group of places live. Kept here and not
 * in the memory of the API, so that a restart or a second copy cannot measure
 * past the end of that click.
 */
@Entity('network_live_sessions')
export class NetworkLiveSessionEntity {
  /** `clusters`, or the id of the cluster whose servers are measured. */
  @PrimaryColumn({ type: 'varchar', length: 64 })
  scope: string;

  @Column({ type: 'timestamptz' })
  startedAt: Date;

  /** When a page last asked for a turn: long ago means nobody is looking. */
  @Column({ type: 'timestamptz' })
  askedAt: Date;
}
