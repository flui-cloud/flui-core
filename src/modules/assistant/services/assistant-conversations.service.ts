import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, LessThan, Repository } from 'typeorm';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import {
  POLICY_ENGINE,
  PolicyEngine,
} from '../../iam/interfaces/policy-engine.interface';
import { principalFromUser } from '../../iam/interfaces/iam.types';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { AgentRequestDto } from '../dto/agent-request.dto';
import {
  ConversationDto,
  ConversationSummaryDto,
} from '../dto/conversation.dto';
import { AssistantConversationEntity } from '../entities/assistant-conversation.entity';
import { AgentResult } from '../interfaces/agent';
import {
  ConversationState,
  EMPTY_STATE,
  MAX_STATE_CHARS,
  afterTurn,
  fitted,
  forModel,
  titleFrom,
} from './conversation.core';

const KEPT_PER_PERSON = 100;
const KEPT_FOR_MS = 90 * 24 * 60 * 60_000;
/** Longer than any turn: only a copy of the API that died leaves it to run out. */
const ANSWER_WITHIN_MS = 10 * 60_000;

export const CONVERSATION_BUSY_CODE = 'CONVERSATION_BUSY';
export const NOTHING_TO_CONFIRM_CODE = 'NOTHING_TO_CONFIRM';

/**
 * Chats kept by Flui and scoped to one person and one project. The page only
 * sends what was just typed: what the model reads comes from here, so another
 * account's words cannot end up in the context, whatever the browser holds.
 */
/** Answering a pending action types nothing. */
type KeptTurn = Omit<AgentRequestDto, 'messages'> &
  Partial<Pick<AgentRequestDto, 'messages'>>;

@Injectable()
export class AssistantConversationsService {
  private readonly logger = new Logger(AssistantConversationsService.name);

  constructor(
    @InjectRepository(AssistantConversationEntity)
    private readonly rows: Repository<AssistantConversationEntity>,
    private readonly encryption: EncryptionService,
    @Inject(POLICY_ENGINE) private readonly policy: PolicyEngine,
  ) {}

  async list(
    user: AuthenticatedUser,
    projectId?: string,
  ): Promise<ConversationSummaryDto[]> {
    await this.mustReach(user, projectId);
    const rows = await this.rows.find({
      where: { ownerUserId: user.userId, projectId: projectId ?? IsNull() },
      order: { lastUsedAt: 'DESC' },
      take: KEPT_PER_PERSON,
    });
    return rows.map((row) => this.summary(row));
  }

  async create(
    user: AuthenticatedUser,
    projectId?: string,
  ): Promise<ConversationSummaryDto> {
    await this.mustReach(user, projectId);
    const row = await this.rows.save(
      this.rows.create({
        ownerUserId: user.userId,
        projectId: projectId ?? null,
        titleSealed: this.encryption.encrypt('New chat'),
        stateSealed: null,
        waiting: false,
        busyUntil: null,
        lastUsedAt: new Date(),
      }),
    );
    const extra = await this.rows.find({
      where: { ownerUserId: user.userId },
      order: { lastUsedAt: 'DESC' },
      skip: KEPT_PER_PERSON,
      select: { id: true },
    });
    if (extra.length) await this.rows.delete(extra.map(({ id }) => id));
    return this.summary(row);
  }

  async get(user: AuthenticatedUser, id: string): Promise<ConversationDto> {
    const row = await this.own(user, id);
    const state = this.open(row);
    return {
      ...this.summary(row),
      messages: state.messages,
      pending: state.pending?.actions ?? [],
    };
  }

  async remove(user: AuthenticatedUser, id: string): Promise<void> {
    const { affected } = await this.rows.delete({
      id,
      ownerUserId: user.userId,
    });
    if (!affected) throw gone();
  }

  async removeAll(user: AuthenticatedUser): Promise<{ removed: number }> {
    const { affected } = await this.rows.delete({ ownerUserId: user.userId });
    return { removed: affected ?? 0 };
  }

  /**
   * One turn of a kept chat. What was typed is saved before the answer is
   * asked for, and the answer is saved whether or not the page is still open.
   */
  async turn(
    user: AuthenticatedUser,
    dto: KeptTurn,
    answer: (dto: AgentRequestDto) => Promise<AgentResult>,
  ): Promise<AgentResult> {
    const row = await this.own(user, dto.conversationId);
    await this.claim(row.id);
    try {
      // Read again under the claim: another device may have written meanwhile.
      const fresh = await this.own(user, row.id);
      const { state, title, messages } = this.nextTurn(this.open(fresh), dto);
      if (JSON.stringify(state).length > MAX_STATE_CHARS) {
        throw new ConflictException('This chat is full. Start a new one.');
      }
      await this.save(row.id, state, title);
      const result = await answer({ ...dto, messages });
      await this.save(row.id, fitted(afterTurn(state, result)));
      return result;
    } finally {
      await this.rows.update({ id: row.id }, { busyUntil: null });
    }
  }

  @Cron(CronExpression.EVERY_DAY_AT_4AM)
  async forgetOld(): Promise<void> {
    const { affected } = await this.rows.delete({
      lastUsedAt: LessThan(new Date(Date.now() - KEPT_FOR_MS)),
    });
    if (affected) this.logger.log(`${affected} unused chats removed`);
  }

  private nextTurn(
    state: ConversationState,
    dto: KeptTurn,
  ): {
    state: ConversationState;
    title?: string;
    messages: AgentRequestDto['messages'];
  } {
    if (dto.approvedToolCallIds) {
      if (!state.pending) {
        throw new ConflictException({
          statusCode: 409,
          code: NOTHING_TO_CONFIRM_CODE,
          message: 'Nothing in this chat waits for you any more.',
        });
      }
      const offered = new Set(state.pending.actions.map((a) => a.toolCallId));
      if (dto.approvedToolCallIds.some((id) => !offered.has(id))) {
        throw new BadRequestException('That action is not in this chat.');
      }
      return { state, messages: forModel(state.pending.messages) };
    }
    const typed = dto.messages?.at(-1);
    if (typed?.role !== 'user' || !typed.content?.trim()) {
      throw new BadRequestException('Write something to ask.');
    }
    const next: ConversationState = {
      messages: [...state.messages, { role: 'user', content: typed.content }],
    };
    return {
      state: next,
      title: state.messages.length ? undefined : titleFrom(typed.content),
      messages: forModel(next.messages),
    };
  }

  private async claim(id: string): Promise<void> {
    const claimed = await this.rows
      .createQueryBuilder()
      .update()
      .set({ busyUntil: new Date(Date.now() + ANSWER_WITHIN_MS) })
      .where('id = :id AND ("busyUntil" IS NULL OR "busyUntil" < now())', {
        id,
      })
      .execute();
    if (claimed.affected) return;
    throw new ConflictException({
      statusCode: 409,
      code: CONVERSATION_BUSY_CODE,
      message: 'This chat is already answering. Wait for it to finish.',
    });
  }

  private async save(
    id: string,
    state: ConversationState,
    title?: string,
  ): Promise<void> {
    await this.rows.update(
      { id },
      {
        stateSealed: this.encryption.encrypt(JSON.stringify(state)),
        waiting: !!state.pending,
        lastUsedAt: new Date(),
        ...(title ? { titleSealed: this.encryption.encrypt(title) } : {}),
      },
    );
  }

  private async own(
    user: AuthenticatedUser,
    id: string,
  ): Promise<AssistantConversationEntity> {
    const row = await this.rows.findOne({
      where: { id, ownerUserId: user.userId },
    });
    if (!row) throw gone();
    await this.mustReach(user, row.projectId);
    return row;
  }

  /** A chat about a project ends for whoever lost that project. */
  private async mustReach(
    user: AuthenticatedUser,
    projectId: string | null | undefined,
  ): Promise<void> {
    if (!projectId) return;
    // Permissions name a project by its slug.
    const [project]: { slug: string }[] = await this.rows.manager.query(
      'SELECT slug FROM projects WHERE id = $1',
      [projectId],
    );
    const access = await this.policy.resolveAccess(principalFromUser(user));
    const reaches =
      !!project &&
      this.policy.can(access, IAM_PERMISSION.APP_READ, {
        project: project.slug,
      });
    if (!reaches) throw gone();
  }

  private open(row: AssistantConversationEntity): ConversationState {
    if (!row.stateSealed) return EMPTY_STATE;
    try {
      return JSON.parse(
        this.encryption.decrypt(row.stateSealed),
      ) as ConversationState;
    } catch {
      this.logger.warn(`Chat ${row.id} could not be opened`);
      return EMPTY_STATE;
    }
  }

  private summary(row: AssistantConversationEntity): ConversationSummaryDto {
    let title = 'Chat';
    try {
      title = this.encryption.decrypt(row.titleSealed);
    } catch {
      // Sealed with a key this installation no longer has.
    }
    return {
      id: row.id,
      title,
      projectId: row.projectId,
      lastUsedAt: row.lastUsedAt,
      answering: !!row.busyUntil && row.busyUntil > new Date(),
      waiting: row.waiting,
    };
  }
}

function gone(): NotFoundException {
  return new NotFoundException('This chat does not exist');
}
