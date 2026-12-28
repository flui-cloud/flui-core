import { Injectable, Logger } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import {
  InfrastructureOperationEntity,
  OperationStatus,
} from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { AgentCommandEntity } from '../entities/agent-command.entity';
import { CommandCatalogService } from './command-catalog.service';
import { CommandArguments, isUuid, operationIdIn } from './command.core';
import {
  OBSERVE_FOR_MS,
  OUTCOME_KIND,
  ActionOutcome,
  OutcomeAnswer,
  OutcomeKind,
  seenIn,
  tookEffect,
  watchesWorkload,
} from './command-outcome.core';
import type { OutcomeQuestion } from './outcome-probe';
import {
  OUTCOME_WATCHES,
  OutcomeWatchName,
  OutcomeWatchesService,
} from './outcome-watches.service';
import { WORKLOAD_WATCH, WorkloadWatch } from './workload-watch';

export type Observation =
  | { state: 'waiting'; says: string; observed?: Record<string, unknown> }
  | { state: 'succeeded'; says: string; observed?: Record<string, unknown> }
  | {
      state: 'failed' | 'uncertain';
      reason: string;
      says: string;
      observed?: Record<string, unknown>;
    };

const MIGRATION_TABLE: Record<string, string> = {
  app: 'app_migrations',
  db: 'db_migrations',
  full: 'full_migrations',
};
const WATCH_FOR_MS = 24 * 60 * 60_000;

/** Looks at what is really there, which is the only thing that can be called an outcome. */
@Injectable()
export class CommandObserverService {
  private readonly logger = new Logger(CommandObserverService.name);

  constructor(
    @InjectRepository(InfrastructureOperationEntity)
    private readonly operations: Repository<InfrastructureOperationEntity>,
    private readonly db: DataSource,
    private readonly modules: ModuleRef,
    private readonly catalog: CommandCatalogService,
    private readonly watches: OutcomeWatchesService,
  ) {}

  /** The operation this command started, found by the mark it left on it. */
  async operationOf(command: AgentCommandEntity): Promise<string | undefined> {
    if (!command.dispatchedAt) return undefined;
    const row = await this.operations.findOne({
      where: { commandId: command.id },
      order: { createdAt: 'ASC' },
    });
    return row?.id;
  }

  async observe(
    command: AgentCommandEntity,
    args: CommandArguments | undefined,
    result: unknown,
    now = new Date(),
  ): Promise<Observation> {
    const since = command.dispatchedAt ?? command.createdAt;
    const spent = now.getTime() - since.getTime();
    const outcome = this.outcomeOf(command);
    // Before the operation: a watched route can start one that is only a part of its work.
    if (typeof outcome === 'object' && 'watch' in outcome) {
      return this.watched(
        outcome.watch,
        {
          args,
          result,
          since,
          commandId: command.id,
          operationId: command.operationId ?? undefined,
        },
        spent,
      );
    }
    if (command.operationId) return this.operation(command.operationId, spent);
    if (watchesWorkload(outcome)) {
      return this.workload(outcome, args, spent);
    }
    if (outcome === OUTCOME_KIND.MIGRATION) {
      return this.migration(command, args, result, spent);
    }
    if (outcome === OUTCOME_KIND.SAVED) {
      return {
        state: 'succeeded',
        says: 'Saved. Flui applies it by itself from here.',
      };
    }
    if (outcome === OUTCOME_KIND.OPERATION) {
      return {
        state: 'uncertain',
        reason: 'operation_missing',
        says: 'It was sent, but the operation it should have started is not on record.',
      };
    }
    if (typeof outcome === 'object' && 'read' in outcome) {
      return result === undefined
        ? {
            state: 'uncertain',
            reason: 'answer_lost',
            says: 'It was sent, but its answer was not kept, so Flui cannot say how it went.',
          }
        : answered(outcome.read(result, args));
    }
    return { state: 'succeeded', says: 'Done.' };
  }

  /** The operation a route names in its answer, when it starts none of its own. */
  operationNamed(
    command: AgentCommandEntity,
    result: unknown,
    args: CommandArguments | undefined,
  ): string | undefined {
    const outcome = this.outcomeOf(command);
    if (typeof outcome === 'object' && 'operation' in outcome) {
      const id = outcome.operation(result, args);
      return isUuid(id) ? id : undefined;
    }
    return operationIdIn(result);
  }

  private outcomeOf(command: AgentCommandEntity): ActionOutcome | undefined {
    return this.catalog.get(command.action)?.decl.outcome;
  }

  private async watched(
    name: OutcomeWatchName,
    question: OutcomeQuestion,
    spent: number,
  ): Promise<Observation> {
    let seen: Observation;
    try {
      seen = await this.watches.look(name, question);
    } catch (error) {
      this.logger.warn(`Could not follow ${name}: ${String(error)}`);
      seen = { state: 'waiting', says: 'Checking the result.' };
    }
    return seen.state === 'waiting' && spent > OUTCOME_WATCHES[name].within
      ? {
          state: 'uncertain',
          reason: 'not_reached',
          observed: seen.observed,
          says: `It was sent, but Flui did not see it finish in time. Last seen: ${seen.says}`,
        }
      : seen;
  }

  /**
   * After an interruption: did the effect happen? `undefined` is an honest
   * answer, and it stops the command from being sent again.
   */
  async wasDone(
    command: AgentCommandEntity,
    args: CommandArguments | undefined,
  ): Promise<{ done: boolean | undefined; operationId?: string }> {
    const operationId = await this.operationOf(command);
    if (operationId) return { done: true, operationId };
    // The route answered, so the change was made: what is open is how it ended.
    if (command.resultSealed) {
      return { done: true, operationId: command.operationId ?? undefined };
    }
    const kind = this.outcomeOf(command);
    if (!watchesWorkload(kind)) return { done: undefined };
    try {
      const state = await this.look(args);
      return { done: tookEffect(kind, command.id, args?.body, state) };
    } catch (error) {
      this.logger.warn(
        `Could not check command ${command.id}: ${String(error)}`,
      );
      return { done: undefined };
    }
  }

  private async operation(id: string, spent: number): Promise<Observation> {
    const row = await this.operations.findOne({ where: { id } });
    if (!row) {
      return {
        state: 'uncertain',
        reason: 'operation_missing',
        says: 'The operation it started is no longer on record.',
      };
    }
    const observed = {
      operationId: id,
      operationStatus: row.status,
      progress: row.progress ?? null,
    };
    if (row.status === OperationStatus.COMPLETED) {
      return { state: 'succeeded', observed, says: 'Completed.' };
    }
    if (
      row.status === OperationStatus.FAILED ||
      row.status === OperationStatus.CANCELLED
    ) {
      return {
        state: 'failed',
        reason: row.status === OperationStatus.FAILED ? 'failed' : 'cancelled',
        observed,
        says:
          row.errorMessage?.trim() ||
          (row.status === OperationStatus.FAILED ? 'It failed.' : 'Cancelled.'),
      };
    }
    if (spent > WATCH_FOR_MS) {
      return {
        state: 'uncertain',
        reason: 'not_reached',
        observed,
        says: 'The operation it started has been open for more than a day.',
      };
    }
    return { state: 'waiting', observed, says: 'In progress.' };
  }

  private async workload(
    kind: OutcomeKind,
    args: CommandArguments | undefined,
    spent: number,
  ): Promise<Observation> {
    const late = spent > OBSERVE_FOR_MS;
    try {
      const state = await this.look(args);
      const seen = seenIn(kind, args?.body, state);
      if (seen.state === 'done') {
        return { state: 'succeeded', says: seen.says, observed: seen.observed };
      }
      if (!late) {
        return { state: 'waiting', says: seen.says, observed: seen.observed };
      }
      return {
        state: 'failed',
        reason: 'not_reached',
        says: `The change was made, but the application did not get there in time. ${seen.says}`,
        observed: seen.observed,
      };
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      return late
        ? {
            state: 'uncertain',
            reason: 'not_observable',
            says: `The change was sent, but its result could not be read: ${why}`,
          }
        : { state: 'waiting', says: 'Waiting for the cluster to answer.' };
    }
  }

  private look(args: CommandArguments | undefined) {
    const id = args?.params.appId ?? args?.params.id;
    if (!id) throw new Error('no application named');
    return this.modules
      .get<WorkloadWatch>(WORKLOAD_WATCH, { strict: false })
      .look(id);
  }

  private async migration(
    command: AgentCommandEntity,
    args: CommandArguments | undefined,
    result: unknown,
    spent: number,
  ): Promise<Observation> {
    const [, verb, family, step] =
      /^(\w+) \/(app|db|full)-migrations(?:\/:id)?(?:\/([\w-]+))?$/.exec(
        command.action,
      ) ?? [];
    const id =
      args?.params.id ?? (result as { id?: unknown } | null | undefined)?.id;
    if (!family || !isUuid(id)) return { state: 'succeeded', says: 'Done.' };
    if (step === 'destroy-source') {
      return { state: 'succeeded', says: 'The source was removed.' };
    }
    const rows: { status: string; errorMessage: string | null }[] =
      await this.db.query(
        `SELECT status::text AS status, "errorMessage" FROM ${MIGRATION_TABLE[family]} WHERE id = $1`,
        [id],
      );
    const status = rows[0]?.status;
    const observed = { migrationId: id, migrationStatus: status ?? null };
    const wanted = migrationGoal(verb, step);
    if (status && wanted.includes(status)) {
      return {
        state: 'succeeded',
        observed,
        says: `The migration is ${status}.`,
      };
    }
    if (!status || ['failed', 'failed_forward', 'aborted'].includes(status)) {
      return {
        state: 'failed',
        reason: status ?? 'gone',
        observed,
        says: rows[0]?.errorMessage || `The migration is ${status ?? 'gone'}.`,
      };
    }
    return spent > WATCH_FOR_MS
      ? {
          state: 'uncertain',
          reason: 'not_reached',
          observed,
          says: `The migration has been ${status} for more than a day.`,
        }
      : { state: 'waiting', observed, says: `The migration is ${status}.` };
  }
}

function answered(answer: OutcomeAnswer): Observation {
  return answer.state === 'succeeded'
    ? { state: 'succeeded', says: answer.says }
    : {
        state: answer.state,
        says: answer.says,
        reason: answer.reason ?? answer.state,
      };
}

function migrationGoal(verb: string, step: string | undefined): string[] {
  if (verb === 'DELETE') return ['aborted'];
  if (step === 'cutover') return ['bridging', 'completed'];
  return ['ready', 'synced', 'bridging', 'completed'];
}
