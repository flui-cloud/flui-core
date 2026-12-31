import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/**
 * A speed test somebody asked for. Kept in the database so that every copy of
 * the API sees the one under way, its pause and how many the day has had.
 */
@Entity('network_speed_tests')
@Index('IDX_network_speed_tests_startedAt', ['startedAt'])
export class NetworkSpeedTestEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /** `clusters`, or the id of the cluster whose servers were tested. */
  @Column({ type: 'varchar', length: 64 })
  scope: string;

  @Column({ type: 'varchar', length: 512 })
  link: string;

  @Column({ type: 'timestamptz' })
  startedAt: Date;

  /** Null while it runs: the database lets one row at a time be so. */
  @Column({ type: 'timestamptz', nullable: true })
  endedAt: Date | null;

  /** Megabits a second from the first place to the second, so far or in the end. */
  @Column({ type: 'real', nullable: true })
  forth: number | null;

  @Column({ type: 'real', nullable: true })
  back: number | null;

  /** Why there is no result. */
  @Column({ type: 'varchar', length: 300, nullable: true })
  problem: string | null;
}
