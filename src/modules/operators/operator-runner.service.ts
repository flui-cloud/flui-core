import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { CommandPrincipalService } from '../action-cycle/commands/command-principal.service';
import { ActionProposalEntity } from '../action-cycle/entities/action-proposal.entity';
import { ApplicationEntity } from '../applications/entities/application.entity';
import { ApplicationAccessService } from '../applications/services/application-access.service';
import {
  ChatCompletionMessage,
  ChatTool,
  ToolCall,
} from '../assistant/interfaces/chat-completion';
import { AssistantInferenceService } from '../assistant/services/assistant-inference.service';
import {
  AssistantLlmService,
  estimatePromptTokens,
} from '../assistant/services/assistant-llm.service';
import { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { ApiKeyService } from '../auth/services/api-key.service';
import { applicationAccessWithheld } from '../auth/utils/credential-ceiling.util';
import { IAM_PERMISSION } from '../iam/constants/iam-permissions';
import { InferenceUsageService } from '../inference/services/inference-usage.service';
import { McpAuditRepository } from '../mcp/repositories/mcp-audit.repository';
import { McpApiClient } from '../mcp/services/mcp-api.client';
import { McpScopeResolver } from '../mcp/services/mcp-scope.resolver';
import {
  McpToolContext,
  ToolDef,
  runTool,
  toolInputSchema,
} from '../mcp/tools/mcp-tool.util';
import { findTool } from '../mcp/tools/tool-registry';
import { CloudProvider } from '../providers/enums/cloud-provider.enum';
import { InferenceEndpoint } from '../providers/interfaces/inference-capability';
import { OperatorRunEntity } from './entities/operator-run.entity';
import { OperatorEntity } from './entities/operator.entity';
import { OperatorNewsService } from './operator-news.service';
import { promptFor } from './operator-prompt';
import {
  FINISH_TOOL,
  REASONS,
  actionOf,
  plain,
  readOf,
  toolsFor,
  viewOf,
} from './operator-tools';
import {
  DAY_MS,
  LookedAt,
  RUN_LEASE_S,
  RUN_REASON,
  RUN_STATUS,
  RunConclusion,
  RunReason,
  RunStatus,
  runOperationKey,
  shownTrigger,
  usageSurface,
} from './operators.core';

const ROUNDS = 8;
const CALLS_PER_ROUND = 4;
const ANSWER_TOKENS = 1_200;
const RESULT_CHARS = 6_000;
const RENEW_EVERY_MS = (RUN_LEASE_S * 1_000) / 4;

interface Ending {
  status: RunStatus;
  reason?: RunReason;
  conclusion?: RunConclusion;
  requestId?: string;
}

/** The secret this copy opened the key with, once it did. */
interface Held {
  secret?: string;
}

/** The run is no longer this copy's to carry on. */
class RunLost extends Error {}

interface Work {
  run: OperatorRunEntity;
  operator: OperatorEntity;
  application: ApplicationEntity;
  endpoint: InferenceEndpoint;
  model: string;
  ctx: McpToolContext;
  looked: LookedAt[];
  messages: ChatCompletionMessage[];
  tools: ChatTool[];
}

/**
 * One look at one problem: it reads, then ends with a conclusion or by asking
 * for one change. It calls the API like any other agent, with a key of its own
 * whose secret exists only while the run lasts, so what it may reach, what has
 * to be asked and what is written down are decided there and not here.
 */
@Injectable()
export class OperatorRunnerService {
  private readonly logger = new Logger(OperatorRunnerService.name);
  private stopping = false;

  constructor(
    @InjectRepository(OperatorRunEntity)
    private readonly runs: Repository<OperatorRunEntity>,
    @InjectRepository(ActionProposalEntity)
    private readonly requests: Repository<ActionProposalEntity>,
    private readonly principals: CommandPrincipalService,
    private readonly access: ApplicationAccessService,
    private readonly keys: ApiKeyService,
    private readonly inference: AssistantInferenceService,
    private readonly llm: AssistantLlmService,
    private readonly usage: InferenceUsageService,
    private readonly api: McpApiClient,
    private readonly scopes: McpScopeResolver,
    private readonly audit: McpAuditRepository,
    private readonly news: OperatorNewsService,
  ) {}

  /** This copy is going away: runs under way are left for another one to take up. */
  stop(): void {
    this.stopping = true;
  }

  async carryOut(claimed: OperatorRunEntity): Promise<void> {
    const run = await this.runs.findOne({
      where: { id: claimed.id },
      relations: { operator: true, application: true },
    });
    if (!run?.operator || !run.application) return;
    let ending: Ending;
    const looked: LookedAt[] = [];
    const held: Held = {};
    const beat = setInterval(() => void this.renew(run), RENEW_EVERY_MS);
    try {
      ending = await this.look(
        run,
        run.operator,
        run.application,
        looked,
        held,
      );
    } catch (error) {
      if (error instanceof RunLost) return await this.leave(run, held);
      this.logger.warn(`Run ${run.id} stopped: ${(error as Error).message}`);
      ending = {
        status: RUN_STATUS.FAILED,
        reason: RUN_REASON.NO_ANSWER,
        requestId: (await this.requestOf(run, run.operator))?.id,
      };
    } finally {
      clearInterval(beat);
    }
    await this.disarm(run, held);
    await this.end(run, run.operator, looked, ending);
  }

  /** Given up half way: the key is closed before another copy may take the run. */
  private async leave(run: OperatorRunEntity, held: Held): Promise<void> {
    await this.disarm(run, held);
    await this.runs.update(
      { id: run.id, claimToken: run.claimToken ?? undefined },
      { leaseUntil: new Date() },
    );
  }

  /** Only the secret this copy made: a run taken up elsewhere has another. */
  private async disarm(run: OperatorRunEntity, held: Held): Promise<void> {
    if (held.secret) await this.keys.disarm(run.operator!.keyId, held.secret);
  }

  /** One slow answer can outlast the lease, so it is renewed while the work goes on. */
  private async renew(run: OperatorRunEntity): Promise<void> {
    await this.runs
      .query(
        `UPDATE "agent_operator_runs"
            SET "leaseUntil" = now() + make_interval(secs => $2)
          WHERE "id" = $1 AND "claimToken" = $3 AND "status" = 'running'`,
        [run.id, RUN_LEASE_S, run.claimToken],
      )
      .catch((error) =>
        this.logger.warn(
          `Run ${run.id} not renewed: ${(error as Error).message}`,
        ),
      );
  }

  private async look(
    run: OperatorRunEntity,
    operator: OperatorEntity,
    application: ApplicationEntity,
    looked: LookedAt[],
    held: Held,
  ): Promise<Ending> {
    const already = await this.requestOf(run, operator);
    if (already) return asked(already.id, run.conclusion);

    let user: AuthenticatedUser;
    try {
      user = await this.principals.resolve({
        userId: operator.ownerUserId,
        keyId: operator.keyId,
        kind: 'agent',
        roles: {},
      });
    } catch {
      return failed(RUN_REASON.SUSPENDED, RUN_STATUS.CANCELLED);
    }
    if (!(await this.reaches(user, application))) {
      return failed(RUN_REASON.NO_ACCESS);
    }

    let endpoint: InferenceEndpoint;
    let model: string;
    const choice = {
      connectionId: operator.connectionId ?? undefined,
      provider: (operator.provider as CloudProvider) ?? undefined,
      model: operator.model ?? undefined,
    };
    try {
      const surface = usageSurface(operator.id);
      ({ endpoint } = await this.inference.resolveEndpoint(
        choice,
        user,
        surface,
      ));
      model = await this.inference.resolveModel(choice, endpoint);
    } catch (error) {
      this.logger.warn(
        `Run ${run.id} has no model: ${(error as Error).message}`,
      );
      return failed(RUN_REASON.NO_MODEL);
    }
    if (endpoint.spender?.guest) return failed(RUN_REASON.NO_ACCESS);

    const secret = await this.keys.arm(operator.keyId);
    if (!secret) return failed(RUN_REASON.SUSPENDED, RUN_STATUS.CANCELLED);
    held.secret = secret;
    return this.rounds({
      run,
      operator,
      application,
      endpoint,
      model,
      looked,
      ctx: {
        user,
        scopes: this.scopes.resolve(user),
        allowDestructive: false,
        audit: this.audit,
        actor: { kind: 'agent', keyId: operator.keyId },
        surface: 'operator',
        api: this.api.for(
          { authorization: `Bearer ${secret}` },
          'operator',
          runOperationKey(run.id),
        ),
      },
      messages: promptFor({
        operatorName: operator.name,
        instructions: operator.instructions,
        actions: operator.actions,
        application,
        trigger: shownTrigger(
          run.trigger,
          await this.access.can(user, IAM_PERMISSION.DATA_ACCESS, application),
        ),
      }),
      tools: toolsFor(operator.actions),
    });
  }

  private async rounds(work: Work): Promise<Ending> {
    for (let round = 1; round <= ROUNDS; round++) {
      const stopped = await this.stillMine(work);
      if (stopped) return stopped;
      const tools =
        round === ROUNDS
          ? work.tools.filter((tool) => tool.function.name === FINISH_TOOL)
          : work.tools;
      if (!(await this.affords(work, tools))) return failed(RUN_REASON.BUDGET);
      const answer = await this.llm.chat(work.endpoint, {
        model: work.model,
        messages: work.messages,
        tools,
        temperature: 0,
        max_tokens: ANSWER_TOKENS,
      });
      const message = answer.choices?.[0]?.message;
      if (!message) return failed(RUN_REASON.NO_ANSWER);
      work.messages.push(message);
      if (!message.tool_calls?.length) return inWords(message.content);
      const ending = await this.answerCalls(work, message.tool_calls);
      if (ending) return ending;
    }
    return failed(RUN_REASON.NO_ANSWER);
  }

  private async answerCalls(
    work: Work,
    calls: ToolCall[],
  ): Promise<Ending | null> {
    for (const [at, call] of calls.entries()) {
      const name = call.function.name;
      const args = argumentsOf(call);
      if (name === FINISH_TOOL) return finished(args);
      let content: string;
      if (at >= CALLS_PER_ROUND) {
        content = 'Not done: too many calls at once. Ask again if you need it.';
      } else if (readOf(name)) {
        content = await this.read(work, name, args);
      } else if (actionOf(name, work.operator.actions)) {
        const outcome = await this.ask(work, name, args);
        if (typeof outcome !== 'string') return outcome;
        content = outcome;
      } else {
        content = `Refused: '${name}' is not something you may do.`;
      }
      work.messages.push({ role: 'tool', tool_call_id: call.id, content });
    }
    return null;
  }

  private async read(
    work: Work,
    name: string,
    args: Record<string, unknown>,
  ): Promise<string> {
    const { label, subject } = readOf(name)!;
    const { ok, text } = await this.call(work, findTool(name)!, {
      ...args,
      [subject]: work.application.id,
    });
    if (!work.looked.some((seen) => seen.tool === name && seen.ok)) {
      work.looked.push({
        tool: name,
        label,
        ok,
        at: new Date().toISOString(),
      });
      await this.runs.update({ id: work.run.id }, { looked: work.looked });
    }
    return text;
  }

  /** The one change of this run. What was written down about it says whether it was asked, not the answer. */
  private async ask(
    work: Work,
    name: string,
    args: Record<string, unknown>,
  ): Promise<Ending | string> {
    const reasons = REASONS.parse(args);
    const {
      headline: _headline,
      cause: _cause,
      advice: _advice,
      verdict: _verdict,
      ...own
    } = args;
    const conclusion: RunConclusion = {
      headline: reasons.headline ?? work.run.trigger.title,
      cause: reasons.cause ?? null,
      advice: null,
      verdict: 'asked',
    };
    const stopped = await this.stillMine(work);
    if (stopped) return stopped;
    await this.runs.update({ id: work.run.id }, { conclusion });
    const { ok, text } = await this.call(work, findTool(name)!, {
      ...own,
      id: work.application.id,
    });
    const request = await this.requestOf(work.run, work.operator);
    if (request) return asked(request.id, conclusion);
    if (!ok) return text;
    this.logger.error(`Run ${work.run.id}: '${name}' was not asked for`);
    return failed(RUN_REASON.NO_ANSWER);
  }

  private async call(
    work: Work,
    def: ToolDef,
    args: Record<string, unknown>,
  ): Promise<{ ok: boolean; text: string }> {
    const parsed = toolInputSchema(def.inputSchema).safeParse(args);
    if (!parsed.success) {
      return {
        ok: false,
        text: `Wrong arguments: ${plain(parsed.error.message, 400)}`,
      };
    }
    const result = await runTool(
      work.ctx,
      { ...def, forModel: (data) => viewOf(def, data) },
      parsed.data,
    );
    const { content, isError } = result as {
      content?: Array<{ text?: string }>;
      isError?: boolean;
    };
    const text = (content ?? []).map((part) => part.text ?? '').join('\n');
    return { ok: !isError, text: text.slice(0, RESULT_CHARS) || 'Asked.' };
  }

  private requestOf(
    run: OperatorRunEntity,
    operator: OperatorEntity,
  ): Promise<ActionProposalEntity | null> {
    return this.requests.findOne({
      where: {
        ownerUserId: operator.ownerUserId,
        keyId: operator.keyId,
        operationKey: runOperationKey(run.id),
      },
    });
  }

  private async reaches(
    user: AuthenticatedUser,
    application: ApplicationEntity,
  ): Promise<boolean> {
    // A key that lost its list would reach everything its owner does.
    const limited = !!(user.applicationIds?.length || user.projectIds?.length);
    if (
      !limited ||
      application.deletedAt ||
      applicationAccessWithheld(
        user,
        application.id,
        application.projectId ?? null,
      )
    ) {
      return false;
    }
    return this.access.can(user, IAM_PERMISSION.APP_READ, application);
  }

  /** Read before every step: suspending stops a run where it is. */
  private async stillMine(work: Work): Promise<Ending | null> {
    const { run } = work;
    if (this.stopping) throw new RunLost();
    const now = await this.runs.findOne({
      where: { id: run.id },
      relations: { operator: true },
    });
    if (now?.claimToken !== run.claimToken || now?.status !== 'running') {
      throw new RunLost();
    }
    if (!now.operator || now.operator.suspendedAt) {
      return failed(RUN_REASON.SUSPENDED, RUN_STATUS.CANCELLED);
    }
    work.operator = now.operator;
    await this.renew(run);
    return null;
  }

  private async affords(work: Work, tools: ChatTool[]): Promise<boolean> {
    const { operator, messages } = work;
    const spent = await this.usage.tokensOn(
      usageSurface(operator.id),
      operator.ownerUserId,
      new Date(Date.now() - DAY_MS),
    );
    const next = estimatePromptTokens(messages, tools) + ANSWER_TOKENS;
    return spent + next <= operator.tokensPerDay;
  }

  private async end(
    run: OperatorRunEntity,
    operator: OperatorEntity,
    looked: LookedAt[],
    ending: Ending,
  ): Promise<void> {
    const tokens = await this.usage.tokensOn(
      usageSurface(operator.id),
      operator.ownerUserId,
      run.startedAt ?? run.createdAt,
    );
    const { affected } = await this.runs.update(
      { id: run.id, claimToken: run.claimToken ?? undefined },
      {
        status: ending.status,
        reason: ending.reason ?? null,
        ...(ending.conclusion ? { conclusion: ending.conclusion } : {}),
        ...(looked.length ? { looked } : {}),
        requestId: ending.requestId ?? null,
        tokens,
        claimToken: null,
        leaseUntil: null,
        finishedAt: new Date(),
      },
    );
    if (affected) await this.news.finished(run.id);
  }
}

function argumentsOf(call: ToolCall): Record<string, unknown> {
  try {
    const args: unknown = JSON.parse(call.function.arguments || '{}');
    return args && typeof args === 'object' && !Array.isArray(args)
      ? (args as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function failed(
  reason: RunReason,
  status: RunStatus = RUN_STATUS.FAILED,
): Ending {
  return { status, reason };
}

function asked(requestId: string, conclusion: RunConclusion | null): Ending {
  return {
    status: RUN_STATUS.ASKED,
    requestId,
    conclusion: conclusion ?? undefined,
  };
}

function finished(args: Record<string, unknown>): Ending {
  const said = REASONS.parse(args);
  return {
    status: RUN_STATUS.DONE,
    conclusion: {
      headline: said.headline ?? 'It looked, and said nothing',
      cause: said.cause ?? null,
      advice: said.advice ?? null,
      verdict: said.verdict,
    },
  };
}

/** A model that answers in prose instead of ending as it was told. */
function inWords(content: string | null): Ending {
  const [first, ...rest] = (content ?? '').trim().split('\n');
  return first
    ? finished({ headline: first, cause: rest.join(' ') })
    : failed(RUN_REASON.NO_ANSWER);
}
