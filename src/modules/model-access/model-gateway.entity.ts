import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';

/** The one place of a cluster its applications reach models through. */
@Entity('model_gateways')
@Index('UQ_model_gateways_cluster', ['clusterId'], { unique: true })
export class ModelGatewayEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column('uuid')
  clusterId: string;

  @Column('uuid')
  catalogInstallId: string;

  /** What it was last set up with. Another value means there is something to change. */
  @Column({ type: 'varchar', length: 64, nullable: true })
  appliedSetup: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;
}
