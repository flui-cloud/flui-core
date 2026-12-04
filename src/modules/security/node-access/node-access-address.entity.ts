import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';

/**
 * An address someone signed in to a cluster's nodes from, kept so the next
 * sign-in from it is not news. Known per cluster, not per node: a node that
 * joins later would otherwise make every familiar address new again.
 */
@Entity('node_access_addresses')
@Index('uq_node_access_addresses_cluster_address', ['clusterId', 'address'], {
  unique: true,
})
export class NodeAccessAddressEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'uuid' })
  clusterId: string;

  @Column({ type: 'varchar', length: 45 })
  address: string;

  @Column({ type: 'timestamptz' })
  firstSeenAt: Date;

  @Column({ type: 'timestamptz' })
  lastSeenAt: Date;

  /** The node and the account of the latest sign-in, as sshd logged them. */
  @Column({ type: 'varchar', length: 253 })
  lastNode: string;

  @Column({ type: 'varchar', length: 64 })
  lastUser: string;

  @Column({ type: 'boolean', default: false })
  known: boolean;

  @Column({ type: 'timestamptz', nullable: true })
  knownAt: Date | null;

  /** Who marked it known; null for an address of the installation's own nodes. */
  @Column({ type: 'varchar', length: 255, nullable: true })
  knownBy: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;
}
