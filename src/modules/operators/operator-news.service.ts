import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { INBOX_KIND, INBOX_STATE, InboxNote } from '../inbox/inbox.core';
import { InboxService } from '../inbox/inbox.service';
import { OperatorRunEntity } from './entities/operator-run.entity';
import {
  DAY_MS,
  RUN_REASON,
  RUN_STATUS,
  RunReason,
  shownTrigger,
} from './operators.core';

type Told = Pick<InboxNote, 'state' | 'tone' | 'body' | 'rings'>;

/** The skips a person has to know about: nobody is looking any more. */
const STOPPED: Partial<Record<RunReason, string>> = {
  [RUN_REASON.GAVE_UP]: 'The problem came back after every try. It needs you.',
  [RUN_REASON.BUDGET]: 'It used its share of AI for today, so it did not look.',
  [RUN_REASON.DAILY_RUNS]: 'It reached its runs for today, so it did not look.',
};

const BROKE: Partial<Record<RunReason, string>> = {
  [RUN_REASON.NO_MODEL]: 'It has no AI model to work with.',
  [RUN_REASON.BUDGET]: 'It used its share of AI for today half way.',
  [RUN_REASON.NO_ACCESS]: 'It may not reach this application any more.',
};

/** What an Operator tells its owner. A change it asked for is told by the request itself. */
@Injectable()
export class OperatorNewsService {
  constructor(
    @InjectRepository(OperatorRunEntity)
    private readonly runs: Repository<OperatorRunEntity>,
    private readonly inbox: InboxService,
  ) {}

  async skipped(runId: string): Promise<void> {
    const run = await this.read(runId);
    const body = run?.reason ? STOPPED[run.reason] : undefined;
    if (!run || !body) return;
    const day = new Date(Math.floor(Date.now() / DAY_MS) * DAY_MS);
    await this.put(run, `stopped:${run.reason}`, day, {
      state: INBOX_STATE.ATTENTION,
      tone: 'warning',
      rings: 'problem',
      body,
    });
  }

  async finished(runId: string): Promise<void> {
    const run = await this.read(runId);
    if (!run || run.requestId) return;
    const told = toldBy(run);
    if (told) await this.put(run, run.problemKey, run.createdAt, told);
  }

  private read(id: string): Promise<OperatorRunEntity | null> {
    return this.runs.findOne({
      where: { id },
      relations: { operator: true, application: true },
    });
  }

  private async put(
    run: OperatorRunEntity,
    topic: string,
    round: Date,
    told: Told,
  ): Promise<void> {
    await this.inbox.put({
      recipientUserId: run.ownerUserId,
      topicKey: `operator:${run.operatorId}:${topic}`.slice(0, 200),
      kind: INBOX_KIND.ALERT,
      round,
      title: `${run.application?.name ?? 'Application'}: ${run.conclusion?.headline ?? shownTrigger(run.trigger, false).title}`,
      link: `/operators/runs/${run.id}`,
      linkLabel: 'See what it found',
      applicationId: run.applicationId,
      ...told,
    });
  }
}

function toldBy(run: OperatorRunEntity): Told | null {
  if (run.status === RUN_STATUS.DONE) {
    return run.conclusion?.verdict === 'needs_person'
      ? {
          state: INBOX_STATE.ATTENTION,
          tone: 'warning',
          rings: 'problem',
          body: run.conclusion.advice ?? run.conclusion.cause,
        }
      : {
          state: INBOX_STATE.INFO,
          tone: 'info',
          body: run.conclusion?.cause ?? null,
        };
  }
  const why = run.reason ? BROKE[run.reason] : undefined;
  if (!why) return null;
  return { state: INBOX_STATE.ATTENTION, tone: 'warning', body: why };
}
