import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Not, Repository } from 'typeorm';
import { ActionProposalEntity } from './entities/action-proposal.entity';
import { AgentConcessionEntity } from './entities/agent-concession.entity';
import { AgentCommandEntity } from './entities/agent-command.entity';
import {
  ActionBinding,
  PROPOSAL_DECISION,
  PROPOSAL_STATUS,
  PROPOSAL_TTL_MS,
  ProposalDecision,
  argsDigest,
  asksEveryTime,
  bindingOf,
  bodyAsksEveryTime,
  composeSentence,
  concessionCovers,
  dashboardBaseUrl,
  isProposalLive,
  nameToType,
  proposalDecisionUrl,
  renderRoute,
} from './action-cycle.core';
import {
  commandRefusal,
  denied,
  expectedName,
  waiting,
} from './action-cycle.answers';
import { ActionCycleDecl } from './action-cycle.decorator';
import { toldOf } from './action-risks.core';
import { ActionSubjectNames, withNameOf } from './action-subject-names';
import { placeSentence } from './copy-target.core';
import {
  InfrastructureOperationEntity,
  OperationStatus,
} from '../infrastructure/servers/entities/infrastructure-operations.entity';
import { ActionCycleEvents } from './commands/action-cycle.events';
import {
  COMMAND_CODE,
  COMMAND_STATUS,
  CONSENT_TTL_MS,
  CommandArguments,
  CommandRequester,
  DENIAL_STANDS_MS,
  RESULT_KEPT_MS,
  isTerminal,
  movedSince,
  sameTaken,
  shownParameters,
} from './commands/command.core';
import { CommandCatalogService } from './commands/command-catalog.service';
import type { ReplayedResult } from './commands/delegated-command';
import { CommandExecutorService } from './commands/command-executor.service';
import { CommandPrincipalService } from './commands/command-principal.service';
import { CommandSealerService } from './commands/command-sealer.service';
import { CommandTargetService } from './commands/command-target.service';

/** What the guard hands over: everything about one attempt, and nothing about Nest. */
export interface ActionAttempt {
  decl: ActionCycleDecl;
  ownerUserId: string;
  keyId?: string;
  method: string;
  /** Concrete path, API prefix already stripped. */
  path: string;
  params?: Record<string, unknown>;
  query?: Record<string, unknown>;
  body?: unknown;
  /** The client's own name for this operation, when it sent one. */
  operationKey?: string;
  roles?: CommandRequester['roles'];
  scopes?: string[];
}

/** How an attempt was allowed to proceed, for attribution on whatever it starts. */
export interface ActionVerdict {
  /** The standing concession that removed the pause, when one did. */
  grantId?: string;
  /** The request this call belongs to, when it was already carried out. */
  proposalId?: string;
  /** Set when Flui already did this: the answer it got, and nothing runs again. */
  replay?: ReplayedResult;
}

export interface Decision {
  proposal: ActionProposalEntity;
  concession?: AgentConcessionEntity;
  command?: AgentCommandEntity;
}

/** Who is answering, as their own session says. */
export interface Decider {
  userId: string;
  roles?: CommandRequester['roles'];
}

export interface DecisionOptions {
  /** What the person typed, for an action that removes something. */
  confirmName?: string;
  /** Days after which an "always" ends by itself. */
  expiresInDays?: number;
}

const DAY_MS = 86_400_000;
/** How long a named call waits for its own outcome before being told to read it later. */
const NAMED_WAIT_MS = 10_000;
/** Calls of one credential that may be held open at once; the others are told to read the request. */
const HELD_PER_CREDENTIAL = 3;

/**
 * The cycle itself: propose, price, approve, execute, attribute, stop.
 *
 * It lives beside the operations domain rather than inside a panel, because a
 * control that only the panel performs is a control the same credential skips
 * by calling the API directly — and the credential, not the client, is what
 * decides whether an actor is an agent.
 */
@Injectable()
export class ActionCycleService {
  private readonly logger = new Logger(ActionCycleService.name);
  /** How long a repeated call waits for the command it finds under way. */
  repeatWaitMs = 15_000;
  private readonly held = new Map<string, number>();

  constructor(
    @InjectRepository(ActionProposalEntity)
    private readonly proposals: Repository<ActionProposalEntity>,
    @InjectRepository(AgentConcessionEntity)
    private readonly concessions: Repository<AgentConcessionEntity>,
    @InjectRepository(InfrastructureOperationEntity)
    private readonly operations: Repository<InfrastructureOperationEntity>,
    @InjectRepository(AgentCommandEntity)
    private readonly commands: Repository<AgentCommandEntity>,
    private readonly config: ConfigService,
    private readonly sealer: CommandSealerService,
    private readonly targets: CommandTargetService,
    private readonly catalog: CommandCatalogService,
    private readonly executor: CommandExecutorService,
    private readonly principals: CommandPrincipalService,
    private readonly events: ActionCycleEvents,
    @Optional() private readonly subjectNames?: ActionSubjectNames,
  ) {}

  /**
   * Whether this call may go ahead, has already been carried out, or has to
   * be asked about.
   *
   * Throws the typed refusal itself rather than returning it, so a caller that
   * forgets to check a boolean fails closed instead of proceeding.
   */
  async authorize(attempt: ActionAttempt): Promise<ActionVerdict> {
    const binding = bindingOf(attempt.decl.bind, attempt.params);
    const digest = argsDigest(
      attempt.decl.action,
      stringsOf(attempt.params),
      attempt.body,
      attempt.query,
    );
    const existing = await this.sameOperation(attempt, digest);
    if (existing) {
      const settled = await this.answerOf(attempt, existing);
      if (settled) return settled;
    }
    await this.refuseWhileInDoubt(attempt, digest);

    let everyTime = await this.isAnsweredEveryTime(attempt, binding);
    const standing = everyTime
      ? null
      : await this.matchingConcession(attempt, binding);
    if (standing) {
      const verdict = await this.runUnder(standing, attempt, binding, digest);
      if (verdict) return verdict;
      everyTime = true;
    }

    await this.catalog.check(attempt.decl.action, attempt.body);
    await this.subjectNames?.assertDataSaid(
      attempt.decl.action,
      binding,
      attempt.body,
    );
    const proposal = await this.raise(
      attempt,
      binding,
      digest,
      existing,
      everyTime,
    );
    throw waiting(proposal, this.decideUrl(proposal.id));
  }

  /**
   * Nothing when the call takes in, since it was looked at, what a person
   * answers every time: then the permission does not cover it.
   */
  private async runUnder(
    standing: AgentConcessionEntity,
    attempt: ActionAttempt,
    binding: ActionBinding | undefined,
    digest: string,
  ): Promise<ActionVerdict | null> {
    if (attempt.operationKey) {
      await this.catalog.check(attempt.decl.action, attempt.body);
    }
    const fields = attempt.operationKey
      ? await this.describe(attempt, binding, digest, false)
      : null;
    if (await this.isAnsweredEveryTime(attempt, binding)) return null;
    // Fire-and-forget: "when was this last used" is register material, and a
    // failed bookkeeping write must not refuse a call that was allowed.
    void this.concessions
      .update(standing.id, { lastUsedAt: new Date() })
      .catch((error) =>
        this.logger.warn(
          `Could not stamp concession ${standing.id} as used: ${String(error)}`,
        ),
      );
    return fields
      ? this.runNamed(attempt, fields, digest, standing)
      : { grantId: standing.id };
  }

  /** By its action, by what its body adds, by the data it would work on, or by what is there now. */
  private async isAnsweredEveryTime(
    { decl, body }: ActionAttempt,
    binding: ActionBinding | undefined,
  ): Promise<boolean> {
    return (
      asksEveryTime(decl.action) ||
      bodyAsksEveryTime(decl, body) ||
      !!(await this.subjectNames?.holdsRealData(decl.action, binding, body)) ||
      !!(await this.subjectNames?.asksAPerson(decl.action, binding, body))
    );
  }

  /**
   * The request this call repeats, if it repeats one. A client that names its
   * operations is matched by that name, and one that does not by its arguments.
   * The credential is part of the identity: another agent asking for the same
   * thing asks for itself.
   */
  private async sameOperation(
    attempt: ActionAttempt,
    digest: string,
  ): Promise<ActionProposalEntity | null> {
    const mine = {
      ownerUserId: attempt.ownerUserId,
      keyId: attempt.keyId ?? IsNull(),
    };
    if (attempt.operationKey) {
      const named = await this.proposals.findOne({
        where: { ...mine, operationKey: attempt.operationKey },
        order: { createdAt: 'DESC' },
      });
      if (
        named &&
        (named.action !== attempt.decl.action || named.argsDigest !== digest)
      ) {
        throw new ConflictException({
          statusCode: 409,
          code: COMMAND_CODE.KEY_REUSED,
          message:
            'This operation key already names a different call. Use a new key for a new operation.',
          proposalId: named.id,
        });
      }
      return named;
    }
    return this.proposals.findOne({
      where: {
        ...mine,
        action: attempt.decl.action,
        argsDigest: digest,
        operationKey: IsNull(),
      },
      order: { createdAt: 'DESC' },
    });
  }

  /** A new name does not make a call whose last outcome is unknown safe to send again. */
  private async refuseWhileInDoubt(
    attempt: ActionAttempt,
    digest: string,
  ): Promise<void> {
    const same = await this.proposals.find({
      where: {
        ownerUserId: attempt.ownerUserId,
        keyId: attempt.keyId ?? IsNull(),
        action: attempt.decl.action,
        argsDigest: digest,
        status: PROPOSAL_STATUS.APPROVED,
      },
      order: { createdAt: 'DESC' },
      take: 50,
    });
    if (!same.length) return;
    const command = await this.commands.findOne({
      where: {
        proposalId: In(same.map((p) => p.id)),
        status: COMMAND_STATUS.UNCERTAIN,
      },
    });
    const proposal = same.find((p) => p.id === command?.proposalId);
    if (command && proposal) {
      throw commandRefusal(
        proposal,
        command,
        HttpStatus.CONFLICT,
        COMMAND_CODE.UNCERTAIN,
        this.decideUrl(proposal.id),
      );
    }
  }

  /** What a repeated call is told, or nothing when the call may be asked about again. */
  private async answerOf(
    attempt: ActionAttempt,
    existing: ActionProposalEntity,
  ): Promise<ActionVerdict | undefined> {
    const named = !!attempt.operationKey;
    if (existing.status === PROPOSAL_STATUS.DENIED) {
      const since = existing.decidedAt?.getTime() ?? 0;
      if (named || Date.now() - since < DENIAL_STANDS_MS) {
        throw denied(existing);
      }
      return undefined;
    }
    if (existing.status !== PROPOSAL_STATUS.APPROVED) {
      if (named && existing.status !== PROPOSAL_STATUS.PENDING) {
        throw commandRefusal(
          existing,
          null,
          HttpStatus.CONFLICT,
          COMMAND_CODE.FAILED,
          this.decideUrl(existing.id),
        );
      }
      return undefined;
    }

    const found = await this.commands.findOne({
      where: { proposalId: existing.id },
    });
    if (!found) return undefined;
    if (isTerminal(found.status) && !named && this.alreadyTold(found)) {
      return undefined;
    }
    const command = await this.settledSoon(found, attempt);
    if (command.status === COMMAND_STATUS.UNCERTAIN) {
      throw commandRefusal(
        existing,
        command,
        HttpStatus.CONFLICT,
        COMMAND_CODE.UNCERTAIN,
        this.decideUrl(existing.id),
      );
    }
    const done = isTerminal(command.status);

    const answer = this.sealer.openResult(command.resultSealed);
    const canReplay =
      answer &&
      (command.status === COMMAND_STATUS.SUCCEEDED ||
        (command.status === COMMAND_STATUS.OBSERVING && !!command.operationId));
    if (!done && !canReplay) {
      throw commandRefusal(
        existing,
        command,
        HttpStatus.ACCEPTED,
        COMMAND_CODE.RUNNING,
        this.decideUrl(existing.id),
      );
    }
    if (canReplay || command.status === COMMAND_STATUS.SUCCEEDED) {
      return {
        proposalId: existing.id,
        grantId: command.grantId,
        replay: {
          value: canReplay ? answer.value : null,
          commandId: command.id,
          proposalId: existing.id,
          at: command.finishedAt ?? command.dispatchedAt ?? command.updatedAt,
        },
      };
    }
    await this.collected(command.id);
    throw commandRefusal(
      existing,
      command,
      HttpStatus.CONFLICT,
      COMMAND_CODE.FAILED,
      this.decideUrl(existing.id),
    );
  }

  /** The answer reached whoever asked, so the next identical call is a new request. */
  async collected(commandId: string): Promise<void> {
    await this.commands.update(
      { id: commandId, collectedAt: IsNull() },
      { collectedAt: new Date() },
    );
  }

  private async settledSoon(
    found: AgentCommandEntity,
    attempt: ActionAttempt,
  ): Promise<AgentCommandEntity> {
    const who = `${attempt.ownerUserId}:${attempt.keyId ?? ''}`;
    const held = this.held.get(who) ?? 0;
    if (held >= HELD_PER_CREDENTIAL) return found;
    this.held.set(who, held + 1);
    try {
      return await this.waitFor(found);
    } finally {
      const left = (this.held.get(who) ?? 1) - 1;
      if (left > 0) this.held.set(who, left);
      else this.held.delete(who);
    }
  }

  /** A client that repeats its call as soon as the person said yes gets the answer, not "in progress". */
  private async waitFor(
    found: AgentCommandEntity,
  ): Promise<AgentCommandEntity> {
    const until = Date.now() + this.repeatWaitMs;
    let command = found;
    while (
      !isTerminal(command.status) &&
      command.status !== COMMAND_STATUS.UNCERTAIN &&
      !(command.status === COMMAND_STATUS.OBSERVING && command.operationId) &&
      Date.now() < until
    ) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      const now = await this.commands.findOne({ where: { id: command.id } });
      if (!now) return command;
      command = now;
    }
    return command;
  }

  /**
   * A call already allowed by a standing permission, and named by its client:
   * it is written down and carried out like an approved one, so the same name
   * can come back any number of times and mean one effect.
   */
  private async runNamed(
    attempt: ActionAttempt,
    fields: Partial<ActionProposalEntity>,
    digest: string,
    standing: AgentConcessionEntity,
  ): Promise<ActionVerdict> {
    const now = new Date();
    let written: Decision;
    try {
      written = await this.proposals.manager.transaction(async (m) => {
        const proposal = await m.getRepository(ActionProposalEntity).save({
          ...fields,
          status: PROPOSAL_STATUS.APPROVED,
          decidedAt: now,
          decidedByUserId: attempt.ownerUserId,
          concessionId: standing.id,
        });
        const command = await m
          .getRepository(AgentCommandEntity)
          .save(commandFor(proposal, standing.id, attempt.roles, now));
        return { proposal, command };
      });
    } catch (error) {
      if (!isDuplicate(error)) throw error;
      const first = await this.sameOperation(attempt, digest);
      const settled = first && (await this.answerOf(attempt, first));
      if (settled) return settled;
      throw error;
    }
    if (written.command) {
      await this.executor.runNow(written.command.id, NAMED_WAIT_MS);
    }
    const settled = await this.answerOf(attempt, written.proposal);
    if (!settled) throw new ConflictException('This operation has no answer.');
    return settled;
  }

  /** The client has had its answer, so the next identical call means "do it again". */
  private alreadyTold(command: AgentCommandEntity): boolean {
    if (command.collectedAt) return true;
    const finished = command.finishedAt?.getTime() ?? Date.now();
    return Date.now() - finished > RESULT_KEPT_MS;
  }

  private decideUrl(proposalId: string): string {
    return proposalDecisionUrl(
      dashboardBaseUrl((key) => this.config.get<string>(key)),
      proposalId,
    );
  }

  private async matchingConcession(
    attempt: ActionAttempt,
    binding: ActionBinding | undefined,
  ): Promise<AgentConcessionEntity | null> {
    if (!attempt.keyId) return null;
    const candidates = await this.concessions.find({
      where: {
        ownerUserId: attempt.ownerUserId,
        keyId: attempt.keyId,
        action: attempt.decl.action,
        revokedAt: IsNull(),
      },
    });
    const covers = candidates.filter((c) =>
      concessionCovers(c, {
        method: attempt.method,
        path: attempt.path,
        binding,
        keyId: attempt.keyId,
        limits: limitsOf(attempt.decl, attempt.body),
      }),
    );
    if (!covers.some((c) => c.target)) return covers[0] ?? null;
    const now = await this.targets.describe(
      attempt.decl.action,
      argumentsOf(attempt),
    );
    return covers.find((c) => !movedSince(c.target, now)) ?? null;
  }

  /**
   * One open question per operation, so an agent that retries three times asks
   * once. An expired one is asked again under the same id, in today's words
   * and about the resource as it is today. One that would take more or less
   * than it says is closed instead: a yes on its way to it must find nothing.
   */
  private async raise(
    attempt: ActionAttempt,
    binding: ActionBinding | undefined,
    digest: string,
    existing: ActionProposalEntity | null,
    everyTime: boolean,
  ): Promise<ActionProposalEntity> {
    const describe = () => this.describe(attempt, binding, digest, everyTime);
    const open = existing?.status === PROPOSAL_STATUS.PENDING ? existing : null;
    if (open) {
      const { action } = attempt.decl;
      const now = await this.targets.describe(action, argumentsOf(attempt));
      if (sameTaken(open.target, now)) {
        return isProposalLive(open)
          ? open
          : this.askAgain(open, await describe());
      }
      if (!(await this.close(open))) {
        return (
          (await this.proposals.findOne({ where: { id: open.id } })) ?? open
        );
      }
    }

    const fields = await describe();
    try {
      const saved = await this.proposals.save(this.proposals.create(fields));
      this.events.emit({ what: 'raised', proposal: saved });
      return saved;
    } catch (error) {
      if (!isDuplicate(error)) throw error;
      const first = await this.sameOperation(attempt, digest);
      if (!first) throw error;
      return first;
    }
  }

  private async askAgain(
    lapsed: ActionProposalEntity,
    fields: Partial<ActionProposalEntity>,
  ): Promise<ActionProposalEntity> {
    const { affected } = await this.proposals.update(
      {
        id: lapsed.id,
        status: PROPOSAL_STATUS.PENDING,
        expiresAt: lapsed.expiresAt ?? IsNull(),
      },
      fields as never,
    );
    const now = await this.proposals.findOne({ where: { id: lapsed.id } });
    if (affected && now) this.events.emit({ what: 'raised', proposal: now });
    return now ?? lapsed;
  }

  /** False when somebody answered it meanwhile. Its key is free for the one that follows. */
  private async close(open: ActionProposalEntity): Promise<boolean> {
    const patch = {
      status: PROPOSAL_STATUS.EXPIRED,
      argumentsSealed: null,
      operationKey: null,
    };
    const { affected } = await this.proposals.update(
      { id: open.id, status: PROPOSAL_STATUS.PENDING },
      patch,
    );
    if (affected) {
      this.events.emit({
        what: 'decided',
        proposal: Object.assign(open, patch),
      });
    }
    return !!affected;
  }

  /** Everything about the call that is kept: the arguments sealed, the rest for a person to read. */
  private async describe(
    attempt: ActionAttempt,
    binding: ActionBinding | undefined,
    digest: string,
    everyTime: boolean,
  ): Promise<Partial<ActionProposalEntity>> {
    const args = argumentsOf(attempt);
    const { decl, body } = attempt;
    const { action } = decl;
    // Before the words: what joins in between is then in them and not in
    // here, and the yes stops when it runs.
    const target = await this.targets.describe(action, args);
    // Composed here and stored, so what a person reads is what was written
    // down.
    const shown =
      withNameOf(
        target,
        await this.subjectNames?.label(action, binding, body),
      ) ?? withNameOf(target, binding);
    const told = this.subjectNames
      ? await this.subjectNames.told(action, binding, body)
      : body;
    const consequence =
      (bodyAsksEveryTime(decl, body) && decl.everyTime?.consequence) ||
      decl.consequence;
    const typed = nameToType(action, args.params, target?.name);
    return {
      ownerUserId: attempt.ownerUserId,
      keyId: attempt.keyId ?? null,
      action,
      routePath: attempt.path,
      binding: binding ?? null,
      argsDigest: digest,
      operationKey: attempt.operationKey ?? null,
      sentence: composeSentence(decl.sentence, shown, decl.clause, told),
      // A request that cannot state its own edge is not allowed to offer a
      // standing permission. Both halves have to hold — a declared edge, and a
      // credential to attach it to.
      offersAlways:
        !!binding &&
        !!attempt.keyId &&
        !everyTime &&
        (!decl.limits || !!limitsOf(decl, body)),
      estimateRef: decl.estimate
        ? (renderRoute(decl.estimate, attempt.params) ?? null)
        : null,
      consequence:
        [consequence, placeSentence(told)].filter(Boolean).join(' ') || null,
      parameters: shownParameters({ query: args.query, body: told }),
      target,
      requester: {
        userId: attempt.ownerUserId,
        keyId: attempt.keyId,
        keyName: await this.principals.keyName(attempt.keyId),
        kind: 'agent',
        roles: attempt.roles ?? {},
        scopes: attempt.scopes,
        told: toldOf(decl, told, target?.taken),
      },
      confirmByName: !!typed,
      argumentsSealed: this.sealer.sealArguments(args),
      status: PROPOSAL_STATUS.PENDING,
      expiresAt: new Date(Date.now() + PROPOSAL_TTL_MS),
    };
  }

  // ── What a person sees and answers ──────────────────────────────────

  listProposals(
    ownerUserId: string,
    status?: string,
    keyId?: string | null,
  ): Promise<ActionProposalEntity[]> {
    return this.proposals.find({
      where: {
        ownerUserId,
        ...(status ? { status: status as never } : {}),
        ...(keyId === undefined ? {} : { keyId: keyId ?? IsNull() }),
      },
      order: { createdAt: 'DESC' },
      take: 200,
    });
  }

  /** Owner-only on purpose: a proposal is a question addressed to somebody. */
  async ownProposal(
    id: string,
    ownerUserId: string,
    keyId?: string | null,
  ): Promise<ActionProposalEntity> {
    const proposal = await this.proposals.findOne({ where: { id } });
    if (
      proposal?.ownerUserId !== ownerUserId ||
      (keyId !== undefined && (proposal.keyId ?? null) !== keyId)
    ) {
      // The same 404 a missing id gets: somebody else's request must not be
      // distinguishable from one that does not exist.
      throw new NotFoundException(`Request ${id} not found`);
    }
    return proposal;
  }

  /**
   * Records the answer once. The row is locked while it is decided, and a yes
   * is written together with the command that carries it out, so there is no
   * moment at which one exists without the other.
   */
  async decideProposal(
    id: string,
    decider: Decider,
    decision: ProposalDecision,
    options: DecisionOptions = {},
  ): Promise<Decision> {
    await this.ownProposal(id, decider.userId);
    const outcome = await this.proposals.manager.transaction(async (m) => {
      const proposals = m.getRepository(ActionProposalEntity);
      const proposal = await proposals.findOne({
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!proposal) throw new NotFoundException(`Request ${id} not found`);
      this.assertAnswerable(proposal, decision, options);

      const now = new Date();
      if (decision === PROPOSAL_DECISION.DENY) {
        Object.assign(proposal, {
          status: PROPOSAL_STATUS.DENIED,
          decidedAt: now,
          decidedByUserId: decider.userId,
          argumentsSealed: null,
        });
        return { proposal: await proposals.save(proposal) };
      }

      let concession: AgentConcessionEntity | undefined;
      if (decision === PROPOSAL_DECISION.ALWAYS) {
        concession = await m.getRepository(AgentConcessionEntity).save({
          keyId: proposal.keyId ?? null,
          ownerUserId: decider.userId,
          action: proposal.action,
          binding: proposal.binding ?? null,
          limits: await this.limitsAgreedTo(
            m.getRepository(ActionProposalEntity),
            proposal,
          ),
          target: proposal.target ?? null,
          expiresAt: options.expiresInDays
            ? new Date(now.getTime() + options.expiresInDays * DAY_MS)
            : null,
          // Verbatim: the register has to show the sentence that was read, not
          // one re-rendered later from a template that may since have changed.
          sentence: proposal.sentence,
          fromProposalId: proposal.id,
        });
      }
      Object.assign(proposal, {
        status: PROPOSAL_STATUS.APPROVED,
        decidedAt: now,
        decidedByUserId: decider.userId,
        concessionId: concession?.id ?? null,
      });
      const command = await m
        .getRepository(AgentCommandEntity)
        .save(
          commandFor(
            proposal,
            concession?.id ?? proposal.id,
            decider.roles,
            now,
          ),
        );
      return { proposal: await proposals.save(proposal), concession, command };
    });
    this.events.emit({ what: 'decided', ...outcome });
    if (outcome.command) void this.executor.kick(outcome.command.id);
    return outcome;
  }

  private assertAnswerable(
    proposal: ActionProposalEntity,
    decision: ProposalDecision,
    options: DecisionOptions,
  ): void {
    if (proposal.status !== PROPOSAL_STATUS.PENDING) {
      throw new ConflictException({
        statusCode: 409,
        code: COMMAND_CODE.ALREADY_DECIDED,
        message:
          proposal.status === PROPOSAL_STATUS.EXPIRED
            ? 'This request has expired. The agent has to ask again.'
            : `This request was already answered: ${proposal.status === PROPOSAL_STATUS.DENIED ? 'refused' : 'allowed'}.`,
        proposalId: proposal.id,
      });
    }
    if (!isProposalLive(proposal)) {
      throw new ForbiddenException(
        'This request — and the estimate on it — has expired. The agent will raise a fresh one on its next attempt.',
      );
    }
    if (decision === PROPOSAL_DECISION.DENY) return;
    if (
      decision === PROPOSAL_DECISION.ALWAYS &&
      (!proposal.offersAlways || asksEveryTime(proposal.action))
    ) {
      throw new ForbiddenException(
        'This request could not state its own boundary, so it can only be allowed once.',
      );
    }
    if (!proposal.confirmByName) return;
    const expected = expectedName(proposal);
    if (!expected || options.confirmName?.trim() !== expected) {
      throw new BadRequestException({
        statusCode: 400,
        code: COMMAND_CODE.NAME_REQUIRED,
        message: `This removes something. Type its name to allow it: ${expected ?? 'unknown'}.`,
        proposalId: proposal.id,
      });
    }
  }

  private async limitsAgreedTo(
    proposals: Repository<ActionProposalEntity>,
    proposal: ActionProposalEntity,
  ): Promise<Record<string, number> | null> {
    const decl = this.catalog.get(proposal.action)?.decl;
    if (!decl?.limits) return null;
    const sealed = await proposals
      .createQueryBuilder('p')
      .select('p.argumentsSealed', 'sealed')
      .where('p.id = :id', { id: proposal.id })
      .getRawOne<{ sealed: string | null }>();
    const body = sealed?.sealed
      ? this.sealer.openArguments(sealed.sealed).body
      : null;
    const limits = limitsOf(decl, body);
    if (!limits) {
      throw new ForbiddenException(
        'This request does not say how far it goes, so it can only be allowed once.',
      );
    }
    return limits;
  }

  // ── What became of it ───────────────────────────────────────────────

  /** The agent that asked has read how it ended. */
  async readByRequester(command: AgentCommandEntity): Promise<void> {
    if (isTerminal(command.status)) await this.collected(command.id);
  }

  commandsFor(proposalIds: string[]): Promise<AgentCommandEntity[]> {
    if (!proposalIds.length) return Promise.resolve([]);
    return this.commands.find({ where: { proposalId: In(proposalIds) } });
  }

  /** Looks at the real state again, for a command nobody could tell the outcome of. */
  async recheck(proposalId: string, ownerUserId: string): Promise<Decision> {
    const { proposal, command } = await this.uncertain(proposalId, ownerUserId);
    return { proposal, command: await this.executor.recheck(command) };
  }

  /** A person says what they found, which frees the operation to be asked again. */
  async settle(
    proposalId: string,
    ownerUserId: string,
    happened: boolean,
  ): Promise<Decision> {
    const { proposal, command } = await this.uncertain(proposalId, ownerUserId);
    const patch = {
      status: happened ? COMMAND_STATUS.SUCCEEDED : COMMAND_STATUS.FAILED,
      reason: 'settled_by_person',
      message: happened
        ? 'Checked by a person: it went through.'
        : 'Checked by a person: it did not go through.',
      finishedAt: new Date(),
      claimToken: null,
      leaseUntil: null,
    };
    const { affected } = await this.commands.update(
      { id: command.id, status: COMMAND_STATUS.UNCERTAIN },
      patch,
    );
    if (!affected) {
      throw new ConflictException('The outcome is known now. Read it again.');
    }
    await this.proposals.update({ id: proposal.id }, { argumentsSealed: null });
    const settled = Object.assign(command, patch);
    this.events.emit({ what: 'command', proposal, command: settled });
    return { proposal, command: settled };
  }

  private async uncertain(
    proposalId: string,
    ownerUserId: string,
  ): Promise<{ proposal: ActionProposalEntity; command: AgentCommandEntity }> {
    const proposal = await this.ownProposal(proposalId, ownerUserId);
    const command = await this.commands.findOne({ where: { proposalId } });
    if (command?.status !== COMMAND_STATUS.UNCERTAIN) {
      throw new ConflictException(
        'The outcome of this request is not in doubt.',
      );
    }
    return { proposal, command };
  }

  // ── Standing permissions, and taking them back ──────────────────────

  listConcessions(
    ownerUserId: string,
    keyId?: string | null,
  ): Promise<AgentConcessionEntity[]> {
    return this.concessions.find({
      where: {
        ownerUserId,
        ...(keyId === undefined ? {} : { keyId: keyId ?? IsNull() }),
      },
      order: { createdAt: 'DESC' },
      take: 200,
    });
  }

  async ownConcession(
    id: string,
    ownerUserId: string,
    keyId?: string | null,
  ): Promise<AgentConcessionEntity> {
    const concession = await this.concessions.findOne({ where: { id } });
    if (
      concession?.ownerUserId !== ownerUserId ||
      (keyId !== undefined && (concession.keyId ?? null) !== keyId)
    ) {
      throw new NotFoundException(`Concession ${id} not found`);
    }
    return concession;
  }

  /**
   * What is still moving under this concession.
   *
   * The revoke dialog is required to say it. A person deciding to take a
   * permission back is entitled to know that three provisionings started under
   * it are still running, because the honest answer to "does this stop them" is
   * "no, not by itself" — and a dialog that hides the question makes the
   * revoke feel like something it is not.
   */
  runningUnder(concessionId: string): Promise<InfrastructureOperationEntity[]> {
    return this.operations.find({
      where: [
        { grantId: concessionId, status: OperationStatus.PENDING },
        { grantId: concessionId, status: OperationStatus.IN_PROGRESS },
      ],
      order: { createdAt: 'DESC' },
      take: 100,
    });
  }

  /**
   * Revoke, and — only if asked — request that what is already running stops.
   *
   * The two halves are deliberately separate verbs joined by one gesture. The
   * revoke is instant and total: the guard reads this table on every request,
   * so nothing else departs under this permission from the moment the row is
   * written. The stop is a *request*, honoured at the next step boundary,
   * because a ten-step provisioning aborted mid-step leaves paid-for debris
   * behind — which is a worse outcome than the one the person was trying to
   * avoid.
   */
  async revoke(
    id: string,
    ownerUserId: string,
    alsoStop = false,
  ): Promise<{
    concession: AgentConcessionEntity;
    stopRequested: string[];
    stillRunning: string[];
  }> {
    const concession = await this.ownConcession(id, ownerUserId);
    if (!concession.revokedAt) {
      concession.revokedAt = new Date();
      concession.revokedByUserId = ownerUserId;
      await this.concessions.save(concession);
    }

    const running = await this.runningUnder(id);
    if (!alsoStop) {
      return {
        concession,
        stopRequested: [],
        stillRunning: running.map((o) => o.id),
      };
    }

    const stopRequested: string[] = [];
    for (const operation of running) {
      await this.operations.update(
        { id: operation.id, cancelRequestedAt: IsNull() },
        { cancelRequestedAt: new Date() },
      );
      stopRequested.push(operation.id);
    }
    return { concession, stopRequested, stillRunning: [] };
  }

  /** Every concession this credential still holds — the panel's "what it may do without asking". */
  activeForKey(
    ownerUserId: string,
    keyId: string,
  ): Promise<AgentConcessionEntity[]> {
    return this.concessions.find({
      where: { ownerUserId, keyId, revokedAt: IsNull() },
    });
  }

  /** Concessions that have been taken back, for the register. */
  revokedFor(ownerUserId: string): Promise<AgentConcessionEntity[]> {
    return this.concessions.find({
      where: { ownerUserId, revokedAt: Not(IsNull()) },
      order: { revokedAt: 'DESC' },
      take: 200,
    });
  }
}

function commandFor(
  proposal: ActionProposalEntity,
  grantId: string,
  roles: CommandRequester['roles'] | undefined,
  now: Date,
): Partial<AgentCommandEntity> {
  return {
    proposalId: proposal.id,
    ownerUserId: proposal.ownerUserId,
    keyId: proposal.keyId ?? null,
    action: proposal.action,
    grantId,
    deciderRoles: roles ?? null,
    status: COMMAND_STATUS.AUTHORIZED,
    consentExpiresAt: new Date(now.getTime() + CONSENT_TTL_MS),
  };
}

function limitsOf(
  decl: ActionCycleDecl,
  body: unknown,
): Record<string, number> | undefined {
  try {
    return decl.limits?.(body);
  } catch {
    return undefined;
  }
}

function argumentsOf(attempt: ActionAttempt): CommandArguments {
  return {
    params: stringsOf(attempt.params),
    query: attempt.query ?? {},
    body: attempt.body ?? null,
  };
}

function stringsOf(
  params: Record<string, unknown> | undefined,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(params ?? {}).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
}

function isDuplicate(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === '23505';
}
