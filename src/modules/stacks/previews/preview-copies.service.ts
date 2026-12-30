import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { PreviewPullRequestsService } from '../../preview-builds/services/preview-pull-requests.service';
import type { CopyAnswers, CopyRemap } from '../core/copy-remap.core';
import type { ForkCopy } from '../core/fork-snapshot.core';
import { instanceNamespace } from '../core/stack-instance-names.core';
import { REHEARSED_CODE } from '../executor/stack-instances.service';
import {
  StackCopyService,
  assertPossible,
} from '../services/stack-copy.service';

/** A component at the commit of a pull request. */
export interface PreviewPart {
  applicationId: string;
  component: string;
  commit: string;
}

export interface PreviewAnswers {
  answers: CopyAnswers;
  /** What a flui.yaml may set and was left out, and why. */
  notes: string[];
  /** What each flui.yaml sets whatever it is deployed for, by component. */
  declared: ForkCopy['declared'];
  /** And how each is started. */
  runs: ForkCopy['runs'];
}

/** The copy of the stack an instance of a pull request is: what its commit sets in it, and whether it can be made. */
@Injectable()
export class PreviewCopiesService {
  constructor(
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    private readonly copies: StackCopyService,
    private readonly pullRequests: PreviewPullRequestsService,
  ) {}

  /** Throws `GithubUnansweredError` rather than taking no answer for nothing to set. */
  async answersOf(parts: PreviewPart[]): Promise<PreviewAnswers> {
    const answers: CopyAnswers = {};
    const notes: string[] = [];
    const declared: ForkCopy['declared'] = {};
    const runs: ForkCopy['runs'] = {};
    for (const { applicationId, component, commit } of parts) {
      const found = await this.pullRequests.valuesFor(applicationId, commit);
      const { values, problem } = found;
      declared[component] = found.declared;
      runs[component] = found.runs;
      if (problem) notes.push(problem);
      for (const [name, value] of Object.entries(values)) {
        answers[component] ??= {};
        answers[component][name] = { use: 'value', value, adds: true };
      }
    }
    return { answers, notes, declared, runs };
  }

  /** The whole copy, without making it. Throws what making it would. */
  async rehearse(
    user: AuthenticatedUser,
    {
      projectId,
      stackId,
      slug,
      clusterId,
    }: { projectId: string; stackId: string; slug: string; clusterId: string },
    answers: CopyAnswers = {},
    fork?: ForkCopy,
  ): Promise<CopyRemap & { left: string[] }> {
    const { remap, left } = await this.copies.foresee(
      user,
      projectId,
      stackId,
      {
        destination: {
          kind: 'instance',
          code: REHEARSED_CODE,
          namespace: instanceNamespace(slug, REHEARSED_CODE),
          clusterId,
          projectId,
        },
        answers,
        fork,
      },
    );
    assertPossible(remap);
    return { ...remap, left };
  }

  /** Variables the answers name and a running instance was made without. Null when it has them all. */
  async missingIn(
    instanceId: string,
    answers: CopyAnswers,
  ): Promise<string | null> {
    const members = await this.applications.find({
      where: { stackInstanceId: instanceId, deletedAt: IsNull() },
    });
    const missing = members.flatMap(({ componentName, env }) => {
      const has = new Set((env ?? []).map((v) => v.name));
      return Object.keys(answers[componentName] ?? {})
        .filter((name) => !has.has(name))
        .map((name) => `${name} of "${componentName}"`);
    });
    return missing.length
      ? `This commit adds ${missing.join(', ')} under environments.preview of its flui.yaml, and its instance was made without. Remove the instance and ask for it again to have it there.`
      : null;
  }
}
