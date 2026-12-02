import { Column, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm';

/**
 * Where the status report goes, when the installation's owner sends it to a
 * pilot centre. One row at most; the token is kept encrypted and never shown.
 */
@Entity('status_report_destination')
export class StatusReportDestinationEntity {
  @PrimaryColumn({ type: 'varchar', length: 16, default: 'default' })
  id: string;

  @Column({ type: 'varchar', length: 512 })
  url: string;

  @Column({ type: 'text' })
  encryptedToken: string;

  @Column({ type: 'varchar', length: 255, nullable: true })
  turnedOnBy: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  lastSentAt: Date | null;

  /** `sent`, or why the last attempt did not arrive. */
  @Column({ type: 'varchar', length: 512, nullable: true })
  lastOutcome: string | null;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}
