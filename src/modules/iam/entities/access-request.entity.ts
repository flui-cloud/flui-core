import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import { IamSelector } from '../interfaces/iam.types';

export type AccessRequestStatus =
  | 'pending'
  | 'approved'
  | 'rejected'
  | 'withdrawn'
  | 'expired';

/**
 * Somebody asking to reach the data of an application, a project or a cluster
 * for a while, with a reason. An owner approves it, which writes a grant that
 * ends on its own, or turns it down.
 */
@Entity('access_requests')
export class AccessRequestEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index()
  @Column({ type: 'varchar', length: 255 })
  requesterEmail: string;

  @Column({ type: 'varchar', length: 64, nullable: true })
  requesterId: string | null;

  /** `cluster` with `scopeRef`, or `selector` naming an application or a project. */
  @Column({ type: 'varchar', length: 16 })
  scopeType: 'cluster' | 'selector';

  @Column({ type: 'varchar', length: 255, nullable: true })
  scopeRef: string | null;

  @Column({ type: 'jsonb', nullable: true })
  selector: IamSelector | null;

  /** What the request reaches, in words: "application shop-api on prod". */
  @Column({ type: 'varchar', length: 255 })
  scopeLabel: string;

  @Column({ type: 'text' })
  reason: string;

  @Column({ type: 'int' })
  durationMinutes: number;

  @Index()
  @Column({ type: 'varchar', length: 16, default: 'pending' })
  status: AccessRequestStatus;

  @Column({ type: 'varchar', length: 255, nullable: true })
  decidedBy: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  decidedAt: Date | null;

  @Column({ type: 'text', nullable: true })
  decisionNote: string | null;

  /** The grant an approval wrote. */
  @Column({ type: 'uuid', nullable: true })
  grantId: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}
