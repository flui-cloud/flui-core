import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import { ActionBinding, ProposalStatus } from '../action-cycle.core';
import type {
  CommandRequester,
  CommandTarget,
  ShownParameter,
} from '../commands/command.core';

/**
 * One thing an agent tried to do and was told to ask about first.
 *
 * **The wait is a row, never a held request.** The call is refused with this
 * row's id and the agent may leave: once a person says yes Flui carries the
 * command out itself, and a later call with the same arguments is given its
 * outcome instead of a second effect.
 *
 * The arguments are kept sealed, only until the command has run. What a person
 * reads is `parameters`, where a value that could be a secret is never shown.
 */
@Entity('action_proposals')
@Index(['ownerUserId', 'status'])
export class ActionProposalEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /**
   * The person the agent acts for, and the only one who may answer.
   *
   * Ownership rather than a permission: a proposal is a question addressed to
   * somebody, and an operator holding the whole instance still has no standing
   * to answer a question that was not asked of them.
   */
  @Column({ type: 'varchar' })
  ownerUserId: string;

  /** `api_keys.id` of the agent credential that asked. No foreign key: the question outlives the key. */
  @Column({ type: 'varchar', nullable: true })
  keyId?: string | null;

  /** Verb + route pattern, e.g. `POST /infrastructure/clusters/:id/workers`. */
  @Column({ type: 'varchar' })
  action: string;

  /** The concrete path, kept for display only — matching is done on the pattern. */
  @Column({ type: 'varchar', nullable: true })
  routePath?: string | null;

  /** The route parameters that pin the resource, when the request could state its edge. */
  @Column({ type: 'jsonb', nullable: true })
  binding?: ActionBinding | null;

  /** sha256 of shape + binding + body. The upsert key, so a retrying agent asks once. */
  @Column({ type: 'varchar' })
  argsDigest: string;

  /** What "always" would concede, in the words shown before the answer. */
  @Column({ type: 'text' })
  sentence: string;

  /**
   * False when the request could not state its own edge — then only "once" is
   * on offer. Stored rather than recomputed so the register can show what was
   * actually offered at the time, not what the code would offer today.
   */
  @Column({ type: 'boolean', default: false })
  offersAlways: boolean;

  /** The GET route that prices this action, already filled in. Never called from the guard. */
  @Column({ type: 'varchar', nullable: true })
  estimateRef?: string | null;

  /**
   * What happens if this is allowed, as the route declared it.
   *
   * Stored beside the sentence rather than rendered from the declaration on
   * read, for the same reason `offersAlways` is: the register has to show what
   * the person was actually told at the time, not what the code would say
   * today.
   */
  @Column({ type: 'varchar', nullable: true })
  consequence?: string | null;

  /** The price, once somebody with a credential has fetched it. */
  @Column({ type: 'jsonb', nullable: true })
  estimate?: Record<string, unknown> | null;

  /** The client's own name for this operation; the same name never means a second one. */
  @Column({ type: 'varchar', nullable: true })
  operationKey?: string | null;

  @Column({ type: 'text', nullable: true, select: false })
  argumentsSealed?: string | null;

  @Column({ type: 'jsonb', nullable: true })
  parameters?: ShownParameter[] | null;

  @Column({ type: 'jsonb', nullable: true })
  target?: CommandTarget | null;

  @Column({ type: 'jsonb', nullable: true })
  requester?: CommandRequester | null;

  /** Allowing it takes typing the resource's name. */
  @Column({ type: 'boolean', default: false })
  confirmByName: boolean;

  @Column({ type: 'varchar', default: 'PENDING' })
  status: ProposalStatus;

  /** After this, the question — and the price on it — is stale and regenerates. */
  @Column({ type: 'timestamptz', nullable: true })
  expiresAt?: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  decidedAt?: Date | null;

  @Column({ type: 'varchar', nullable: true })
  decidedByUserId?: string | null;

  /** The concession written when the answer was "always". */
  @Column({ type: 'varchar', nullable: true })
  concessionId?: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}
