import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';

/**
 * One browser signed in to the dashboard. The browser holds a random value it
 * cannot read, this row its digest; the identity provider's tokens never leave
 * the API, sealed with the platform key.
 */
@Entity('web_sessions')
export class WebSessionEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar', unique: true, select: false })
  secretHash: string;

  @Index()
  @Column({ type: 'uuid' })
  userId: string;

  /** The sign-in application the tokens belong to. Null with local accounts. */
  @Column({ type: 'varchar', nullable: true })
  clientId?: string | null;

  @Column({ type: 'text', nullable: true, select: false })
  accessTokenSealed?: string | null;

  @Column({ type: 'text', nullable: true, select: false })
  refreshTokenSealed?: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  accessExpiresAt?: Date | null;

  @Column({ type: 'timestamptz' })
  renewedAt: Date;

  /** One API copy at a time asks the provider: it accepts a refresh token once. */
  @Column({ type: 'timestamptz', nullable: true })
  renewingUntil?: Date | null;

  @Column({ type: 'varchar' })
  device: string;

  @Column({ type: 'timestamptz' })
  lastSeenAt: Date;

  @Column({ type: 'timestamptz' })
  expiresAt: Date;

  @Column({ type: 'timestamptz', nullable: true })
  endedAt?: Date | null;

  @Column({ type: 'varchar', nullable: true })
  endedReason?: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;
}

/** A sign-in that left for the identity provider and has not come back yet. */
@Entity('web_sign_ins')
export class WebSignInEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar', unique: true })
  stateHash: string;

  /** The browser it left from: an answer brought by another one is refused. */
  @Column({ type: 'varchar' })
  browserHash: string;

  @Column({ type: 'text' })
  secretsSealed: string;

  @Column({ type: 'varchar' })
  clientId: string;

  @Column({ type: 'varchar' })
  redirectUri: string;

  @Column({ type: 'varchar', length: 2048 })
  returnTo: string;

  @Column({ type: 'timestamptz' })
  expiresAt: Date;
}
