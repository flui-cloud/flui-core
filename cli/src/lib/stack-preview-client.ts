import type {
  ForkPreviewsPlanDto,
  RemoveForkPreviewsDto,
  SavedForkPreviewsDto,
  SetForkPreviewsDto,
} from '../../../src/modules/stacks/dto/fork-previews.dto';
import type {
  AskPreviewDto,
  SetStackPreviewsDto,
} from '../../../src/modules/stacks/dto/preview-settings.dto';
import type {
  SavedStackPreviewsDto,
  StackPreviewsPlanDto,
} from '../../../src/modules/stacks/dto/stack-previews-plan.dto';
import type {
  PreviewPullRequestDto,
  StackPreviewsDto,
} from '../../../src/modules/stacks/dto/stack-previews.dto';
import type { ApiClient } from './api-client';
import { StackClient, known } from './stack-client';

export type Previews = StackPreviewsDto;
export type PreviewsInput = SetStackPreviewsDto;
export type PreviewsPlan = StackPreviewsPlanDto;
export type SavedPreviews = SavedStackPreviewsDto;
export type PreviewPullRequest = PreviewPullRequestDto;
export type ForksPlan = ForkPreviewsPlanDto;
export type SavedForks = SavedForkPreviewsDto;
export type Delivery = RemoveForkPreviewsDto['delivery'];

/** It reads the repositories, and saving may write a file and its secrets there. */
const TIMEOUT_MS = 120_000;

/** Temporary instances of the pull requests of a stack. */
export class StackPreviewClient {
  constructor(private readonly api: ApiClient) {}

  static of(stacks: StackClient): StackPreviewClient {
    return new StackPreviewClient(stacks.api);
  }

  get(projectId: string, stackId: string): Promise<Previews> {
    return this.ask(this.api.get(at(projectId, stackId)));
  }

  plan(
    projectId: string,
    stackId: string,
    input: PreviewsInput,
  ): Promise<PreviewsPlan> {
    return this.ask(
      this.api.post(`${at(projectId, stackId)}/plan`, input, {
        timeoutMs: TIMEOUT_MS,
      }),
    );
  }

  set(
    projectId: string,
    stackId: string,
    input: PreviewsInput,
  ): Promise<SavedPreviews> {
    return this.ask(
      this.api.put(at(projectId, stackId), input, { timeoutMs: TIMEOUT_MS }),
    );
  }

  request(
    projectId: string,
    stackId: string,
    input: AskPreviewDto,
  ): Promise<PreviewPullRequest> {
    return this.ask(
      this.api.post(`${at(projectId, stackId)}/pull-requests`, input, {
        timeoutMs: TIMEOUT_MS,
      }),
    );
  }

  planForks(
    projectId: string,
    stackId: string,
    input: SetForkPreviewsDto,
  ): Promise<ForksPlan> {
    return this.ask(
      this.api.post(`${at(projectId, stackId)}/forks/plan`, input, {
        timeoutMs: TIMEOUT_MS,
      }),
    );
  }

  allowForks(
    projectId: string,
    stackId: string,
    input: SetForkPreviewsDto,
  ): Promise<SavedForks> {
    return this.ask(
      this.api.put(`${at(projectId, stackId)}/forks`, input, {
        timeoutMs: TIMEOUT_MS,
      }),
    );
  }

  stopForks(
    projectId: string,
    stackId: string,
    delivery: Delivery,
  ): Promise<SavedForks> {
    const query = delivery ? `?delivery=${delivery}` : '';
    return this.ask(
      this.api.delete(`${at(projectId, stackId)}/forks${query}`, {
        timeout: TIMEOUT_MS,
      }),
    );
  }

  private ask<T>(call: Promise<T>): Promise<T> {
    return known(call, 'previews of pull requests');
  }
}

const at = (projectId: string, stackId: string) =>
  `/projects/${encodeURIComponent(projectId)}/stacks/${encodeURIComponent(stackId)}/previews`;
