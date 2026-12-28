import {
  BeforeApplicationShutdown,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import { DataSource, Repository } from 'typeorm';
import {
  runWithActorContext,
  setCurrentActor,
  setCurrentCommand,
  setCurrentGrant,
} from '../../auth/utils/actor-context';
import { ActionProposalEntity } from '../entities/action-proposal.entity';
import { AgentCommandEntity } from '../entities/agent-command.entity';
import { AgentConcessionEntity } from '../entities/agent-concession.entity';
import { ActionCycleEvents } from './action-cycle.events';
import {
  BLOCKED_REASON,
  COMMAND_STATUS,
  CommandArguments,
  EFFECT,
  HEARTBEAT_MS,
  LEASE_MS,
  changedSince,
  isTerminal,
} from './command.core';
import { CommandCatalogService } from './command-catalog.service';
import {
  CommandObserverService,
  Observation,
} from './command-observer.service';
import { CommandPrincipalService } from './command-principal.service';
import { CommandSealerService } from './command-sealer.service';
import { CommandTargetService } from './command-target.service';

const AT_ONCE = 4;
const DRAIN_MS = 20_000;
const LOOK_AGAIN_S = 4;
/** A copy that lost its claim may still be inside the call, so "nothing changed" is believed only after this. */
const SETTLES_AFTER_MS = 3 * 60_000;

type Patch = Partial<
  Pick<
    AgentCommandEntity,
    | 'status'
    | 'reason'
    | 'message'
    | 'operationId'
    | 'observed'
    | 'resultSealed'
  >
>;

/** The row was taken by another copy of the API while this one worked on it. */
class ClaimLost extends Error {}

/**
 * Carries out approved commands. A command is a row before it is anything
 * else: whichever copy of the API claims it runs it, and a copy that stops
 * half way leaves enough behind for another to find out what happened instead
 * of doing it twice.
 */
@Injectable()
export class CommandExecutorService implements BeforeApplicationShutdown {
  private readonly logger = new Logger(CommandExecutorService.name);
  private readonly inFlight = new Set<Promise<void>>();
  private stopping = false;

  constructor(
    @InjectRepository(AgentCommandEntity)
    private readonly commands: Repository<AgentCommandEntity>,
    @InjectRepository(ActionProposalEntity)
    private readonly proposals: Repository<ActionProposalEntity>,
    @InjectRepository(AgentConcessionEntity)
    private readonly concessions: Repository<AgentConcessionEntity>,
    private readonly db: DataSource,
    private readonly catalog: CommandCatalogService,
    private readonly principals: CommandPrincipalService,
    private readonly targets: CommandTargetService,
    private readonly sealer: CommandSealerService,
    private readonly observer: CommandObserverService,
    private readonly events: ActionCycleEvents,
  ) {}

  @Cron(CronExpression.EVERY_5_SECONDS)
  async sweep(): Promise<void> {
    while (!this.stopping && this.inFlight.size < AT_ONCE) {
      const command = await this.claim();
      if (!command) return;
      void this.track(this.advance(command));
    }
  }

  /** Starts one command now rather than at the next sweep. */
  kick(commandId: string): Promise<void> {
    if (this.stopping) return Promise.resolve();
    return this.track(
      this.claim(commandId).then((command) =>
        command ? this.advance(command) : undefined,
      ),
    );
  }

  /** The same, waiting for it up to a point. */
  async runNow(commandId: string, waitMs: number): Promise<void> {
    await Promise.race([
      this.kick(commandId),
      new Promise((resolve) => setTimeout(resolve, waitMs).unref()),
    ]);
  }

  async beforeApplicationShutdown(): Promise<void> {
    this.stopping = true;
    await Promise.race([
      Promise.allSettled(this.inFlight),
      new Promise((resolve) => setTimeout(resolve, DRAIN_MS).unref()),
    ]);
  }

  /** Resolves when nothing started by this copy is still running. */
  async idle(): Promise<void> {
    while (this.inFlight.size) await Promise.allSettled(this.inFlight);
  }

  /** Looks again at a command whose outcome could not be told. */
  async recheck(command: AgentCommandEntity): Promise<AgentCommandEntity> {
    const claimed = await this.claim(command.id, true);
    if (claimed) await this.advance(claimed);
    return (
      (await this.commands.findOne({ where: { id: command.id } })) ?? command
    );
  }

  private track(work: Promise<unknown>): Promise<void> {
    const run: Promise<void> = work
      .then(() => undefined)
      .catch((error) =>
        this.logger.error(`A command could not be advanced: ${String(error)}`),
      )
      .finally(() => this.inFlight.delete(run));
    this.inFlight.add(run);
    return run;
  }

  private async claim(
    id?: string,
    uncertainToo = false,
  ): Promise<AgentCommandEntity | null> {
    const token = randomUUID();
    const due = [
      `status = '${COMMAND_STATUS.AUTHORIZED}'`,
      `(status IN ('${COMMAND_STATUS.RUNNING}', '${COMMAND_STATUS.OBSERVING}') AND ("leaseUntil" IS NULL OR "leaseUntil" < now()))`,
      ...(uncertainToo ? [`status = '${COMMAND_STATUS.UNCERTAIN}'`] : []),
    ].join(' OR ');
    const rows = await this.db.query(
      `UPDATE agent_commands
          SET "claimToken" = $1,
              "leaseUntil" = now() + make_interval(secs => $2),
              status = CASE WHEN status = '${COMMAND_STATUS.AUTHORIZED}'
                            THEN '${COMMAND_STATUS.RUNNING}' ELSE status END,
              "updatedAt" = now()
        WHERE id = (SELECT id FROM agent_commands
                     WHERE (${due}) ${id ? 'AND id = $3' : ''}
                     ORDER BY (status = '${COMMAND_STATUS.AUTHORIZED}') DESC,
                              "leaseUntil" NULLS FIRST, "createdAt" LIMIT 1
                       FOR UPDATE SKIP LOCKED)
        RETURNING id`,
      id ? [token, LEASE_MS / 1000, id] : [token, LEASE_MS / 1000],
    );
    const claimed = returnedId(rows);
    return claimed
      ? this.commands.findOne({ where: { id: claimed, claimToken: token } })
      : null;
  }

  private async advance(command: AgentCommandEntity): Promise<void> {
    const heartbeat = setInterval(() => {
      void this.renew(command).catch(() => undefined);
    }, HEARTBEAT_MS);
    heartbeat.unref();
    try {
      const proposal = await this.withArguments(command.proposalId);
      if (!proposal) return;
      const args = this.argumentsOf(proposal);
      if (command.status === COMMAND_STATUS.OBSERVING) {
        await this.look(command, proposal, args);
      } else if (command.dispatchedAt) {
        await this.reconcile(command, proposal, args);
      } else {
        await this.start(command, proposal, args);
      }
    } catch (error) {
      if (!(error instanceof ClaimLost)) throw error;
      this.logger.warn(`Command ${command.id} is in other hands now`);
    } finally {
      clearInterval(heartbeat);
    }
  }

  private async start(
    command: AgentCommandEntity,
    proposal: ActionProposalEntity,
    args: CommandArguments | undefined,
  ): Promise<void> {
    if (command.consentExpiresAt.getTime() <= Date.now()) {
      return this.block(
        command,
        proposal,
        BLOCKED_REASON.CONSENT_EXPIRED,
        'It was not started in time, so the approval lapsed. Ask again.',
      );
    }
    if (!args || !proposal.requester || !this.catalog.get(command.action)) {
      return this.block(
        command,
        proposal,
        BLOCKED_REASON.UNSUPPORTED,
        'This request does not hold what is needed to run it. Ask again.',
      );
    }
    if (await this.takenBack(command)) {
      return this.block(
        command,
        proposal,
        BLOCKED_REASON.STOPPED,
        'The permission it ran under was taken back.',
      );
    }

    let user;
    try {
      user = await this.principals.resolve(
        proposal.requester,
        command.deciderRoles,
      );
    } catch (error) {
      if (!(error instanceof HttpException)) return this.release(command);
      return this.block(
        command,
        proposal,
        BLOCKED_REASON.REQUESTER_GONE,
        messageOf(error),
      );
    }

    let changed: string | undefined;
    try {
      const now = await this.targets.read(command.action, args);
      changed = changedSince(proposal.target, now);
      if (proposal.target && !now) {
        return this.block(
          command,
          proposal,
          BLOCKED_REASON.TARGET_GONE,
          'What it was about is no longer there.',
        );
      }
    } catch (error) {
      this.logger.warn(
        `Command ${command.id} waits: its target cannot be read (${String(error)})`,
      );
      return this.release(command);
    }
    if (changed) {
      return this.block(
        command,
        proposal,
        BLOCKED_REASON.TARGET_CHANGED,
        `It changed after you were asked: ${changed}. Ask again.`,
      );
    }

    await this.dispatch(command, proposal, args, user);
  }

  private async dispatch(
    command: AgentCommandEntity,
    proposal: ActionProposalEntity,
    args: CommandArguments,
    user: Awaited<ReturnType<CommandPrincipalService['resolve']>>,
  ): Promise<void> {
    const actor = { kind: 'agent' as const, keyId: command.keyId ?? undefined };
    let result: unknown;
    try {
      result = await runWithActorContext(async () => {
        setCurrentActor(actor);
        setCurrentGrant(command.grantId);
        setCurrentCommand(command.id);
        return this.catalog.run(command.action, args, {
          commandId: command.id,
          grantId: command.grantId,
          user,
          actor,
          onDispatch: () => this.markDispatched(command),
        });
      });
    } catch (error) {
      return this.notRun(command, proposal, args, error);
    }

    const operationId =
      this.observer.operationNamed(command, result, args) ??
      (await this.observer.operationOf(command));
    await this.write(command, proposal, {
      status: COMMAND_STATUS.OBSERVING,
      operationId: operationId ?? null,
      resultSealed: this.sealer.sealResult(result),
      message: 'Sent. Checking the result.',
    });
    await this.look(command, proposal, args, result);
  }

  private async notRun(
    command: AgentCommandEntity,
    proposal: ActionProposalEntity,
    args: CommandArguments,
    error: unknown,
  ): Promise<void> {
    if (error instanceof ClaimLost) throw error;
    const status = error instanceof HttpException ? error.getStatus() : 500;
    if (!command.dispatchedAt) {
      if (
        error instanceof ForbiddenException ||
        error instanceof UnauthorizedException
      ) {
        return this.block(
          command,
          proposal,
          BLOCKED_REASON.NOT_ALLOWED,
          messageOf(error),
        );
      }
      if (error instanceof NotFoundException) {
        return this.block(
          command,
          proposal,
          BLOCKED_REASON.TARGET_GONE,
          messageOf(error),
        );
      }
      if (status < 500) {
        return this.block(
          command,
          proposal,
          BLOCKED_REASON.UNSUPPORTED,
          messageOf(error),
        );
      }
      this.logger.warn(
        `Command ${command.id} could not start yet: ${messageOf(error)}`,
      );
      return this.release(command);
    }
    const effect = effectOf(error);
    if (effect === EFFECT.PARTLY) {
      return this.write(command, proposal, {
        status: COMMAND_STATUS.FAILED,
        reason: 'partly_done',
        message: messageOf(error),
      });
    }
    const refused = status < 500 || effect === EFFECT.NONE;
    if (refused && !(await this.observer.operationOf(command))) {
      return this.write(command, proposal, {
        status: COMMAND_STATUS.FAILED,
        reason: 'refused',
        message: messageOf(error),
      });
    }
    this.logger.warn(
      `Command ${command.id} was interrupted: ${messageOf(error)}`,
    );
    return this.reconcile(command, proposal, args, messageOf(error));
  }

  /** The effect was about to happen and nobody recorded how it went. */
  private async reconcile(
    command: AgentCommandEntity,
    proposal: ActionProposalEntity,
    args: CommandArguments | undefined,
    why?: string,
  ): Promise<void> {
    const { done, operationId } = await this.observer.wasDone(command, args);
    if (done) {
      await this.write(command, proposal, {
        status: COMMAND_STATUS.OBSERVING,
        operationId: operationId ?? null,
        reason: null,
        message: 'Found under way after an interruption. Checking the result.',
      });
      return this.look(command, proposal, args);
    }
    const since = Date.now() - (command.dispatchedAt?.getTime() ?? 0);
    if (done === false && !why && since < SETTLES_AFTER_MS) {
      return this.write(
        command,
        proposal,
        { message: 'It was interrupted. Checking what happened.' },
        LOOK_AGAIN_S * 1000,
      );
    }
    if (done === false) {
      return this.write(command, proposal, {
        status: COMMAND_STATUS.FAILED,
        reason: 'interrupted',
        message: why
          ? `It did not go through: ${why}`
          : 'It was interrupted before it changed anything.',
      });
    }
    return this.write(command, proposal, {
      status: COMMAND_STATUS.UNCERTAIN,
      reason: 'interrupted',
      message: why
        ? `It stopped with an error, and Flui cannot tell how far it went: ${why}`
        : 'It was interrupted and Flui cannot tell whether it went through. Check before asking again.',
    });
  }

  private async look(
    command: AgentCommandEntity,
    proposal: ActionProposalEntity,
    args: CommandArguments | undefined,
    result?: unknown,
  ): Promise<void> {
    const seen: Observation = await this.observer.observe(
      command,
      args,
      result ?? this.sealer.openResult(command.resultSealed)?.value,
    );
    if (seen.state === 'waiting') {
      return this.write(
        command,
        proposal,
        {
          status: COMMAND_STATUS.OBSERVING,
          observed: seen.observed ?? null,
          message: seen.says,
        },
        LOOK_AGAIN_S * 1000,
      );
    }
    return this.write(command, proposal, {
      status:
        seen.state === 'succeeded'
          ? COMMAND_STATUS.SUCCEEDED
          : seen.state === 'failed'
            ? COMMAND_STATUS.FAILED
            : COMMAND_STATUS.UNCERTAIN,
      reason: seen.state === 'succeeded' ? null : seen.reason,
      message: seen.says,
      observed: seen.observed ?? null,
    });
  }

  private block(
    command: AgentCommandEntity,
    proposal: ActionProposalEntity,
    reason: string,
    message: string,
  ): Promise<void> {
    return this.write(command, proposal, {
      status: COMMAND_STATUS.BLOCKED,
      reason,
      message,
    });
  }

  /** The last thing before the effect, and it only succeeds for whoever still holds the claim. */
  private async markDispatched(command: AgentCommandEntity): Promise<void> {
    const rows = await this.db.query(
      `UPDATE agent_commands
          SET "dispatchedAt" = now(), "updatedAt" = now()
        WHERE id = $1 AND "claimToken" = $2 AND status = $3
          AND "dispatchedAt" IS NULL AND "consentExpiresAt" > now()
        RETURNING id`,
      [command.id, command.claimToken, COMMAND_STATUS.RUNNING],
    );
    if (!returnedId(rows)) throw new ClaimLost();
    command.dispatchedAt = new Date();
  }

  private async renew(command: AgentCommandEntity): Promise<void> {
    await this.db.query(
      `UPDATE agent_commands SET "leaseUntil" = now() + make_interval(secs => $3)
        WHERE id = $1 AND "claimToken" = $2`,
      [command.id, command.claimToken, LEASE_MS / 1000],
    );
  }

  /** Back in the queue, nothing done: the next sweep tries again until the approval lapses. */
  private async release(command: AgentCommandEntity): Promise<void> {
    await this.db.query(
      `UPDATE agent_commands
          SET "leaseUntil" = now() + make_interval(secs => $3), "claimToken" = NULL
        WHERE id = $1 AND "claimToken" = $2 AND "dispatchedAt" IS NULL`,
      [command.id, command.claimToken, LOOK_AGAIN_S],
    );
  }

  private async write(
    command: AgentCommandEntity,
    proposal: ActionProposalEntity,
    patch: Patch,
    leaseMs = LEASE_MS,
  ): Promise<void> {
    const before = command.status;
    const said = command.message;
    const status = patch.status ?? command.status;
    const over = isTerminal(status) || status === COMMAND_STATUS.UNCERTAIN;
    const { affected } = await this.commands.update(
      { id: command.id, claimToken: command.claimToken as string },
      {
        ...patch,
        leaseUntil: over ? null : new Date(Date.now() + leaseMs),
        ...(isTerminal(status) ? { finishedAt: new Date() } : {}),
      } as never,
    );
    if (!affected) throw new ClaimLost();
    Object.assign(command, patch);
    if (isTerminal(status)) {
      await this.proposals.update(
        { id: proposal.id },
        { argumentsSealed: null },
      );
    }
    if (before !== status || said !== command.message) {
      this.events.emit({ what: 'command', proposal, command });
    }
  }

  private async takenBack(command: AgentCommandEntity): Promise<boolean> {
    if (command.grantId === command.proposalId) return false;
    const concession = await this.concessions.findOne({
      where: { id: command.grantId },
    });
    return !concession || !!concession.revokedAt;
  }

  private withArguments(id: string): Promise<ActionProposalEntity | null> {
    return this.proposals
      .createQueryBuilder('p')
      .addSelect('p.argumentsSealed')
      .where('p.id = :id', { id })
      .getOne();
  }

  private argumentsOf(
    proposal: ActionProposalEntity,
  ): CommandArguments | undefined {
    if (!proposal.argumentsSealed) return undefined;
    try {
      return this.sealer.openArguments(proposal.argumentsSealed);
    } catch (error) {
      this.logger.warn(
        `The arguments of request ${proposal.id} cannot be opened: ${String(error)}`,
      );
      return undefined;
    }
  }
}

/** Postgres answers `UPDATE … RETURNING` as `[rows, count]` through TypeORM. */
function returnedId(answer: unknown): string | undefined {
  const rows = (
    Array.isArray(answer) && Array.isArray(answer[0]) ? answer[0] : answer
  ) as { id?: string }[];
  return rows?.[0]?.id;
}

function effectOf(error: unknown): unknown {
  const body = error instanceof HttpException ? error.getResponse() : undefined;
  return typeof body === 'object'
    ? (body as { effect?: unknown }).effect
    : undefined;
}

function messageOf(error: unknown): string {
  if (error instanceof HttpException) {
    const body = error.getResponse();
    const message =
      typeof body === 'object'
        ? (body as { message?: unknown }).message
        : undefined;
    if (Array.isArray(message)) return message.join('; ');
    return typeof message === 'string' ? message : error.message;
  }
  return error instanceof Error ? error.message : String(error);
}
