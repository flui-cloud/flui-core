import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/** What a few connections on one link took, every quarter of an hour. */
@Entity('network_samples')
@Index('UQ_network_samples_scope_at_link', ['scope', 'at', 'link'], {
  unique: true,
})
export class NetworkSampleEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /** `clusters`, or the id of the cluster whose servers were measured. */
  @Column({ type: 'varchar', length: 64 })
  scope: string;

  @Column({ type: 'varchar', length: 512 })
  link: string;

  @Column({ type: 'timestamptz' })
  at: Date;

  /** Half of the answers were quicker than this. Null when none came. */
  @Column({ type: 'real', nullable: true })
  ms: number | null;

  /** Between the quickest answer and the slowest. */
  @Column({ type: 'real', nullable: true })
  spread: number | null;

  @Column({ type: 'int' })
  sent: number;

  @Column({ type: 'int' })
  lost: number;
}
