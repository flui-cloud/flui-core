import { HttpException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import type { ApplicationEntity } from '../../applications/entities/application.entity';
import { GitBuildSourceConfig } from '../../applications/interfaces/source-config.interface';
import {
  applyPreviewProfile,
  normalizeManifestEnv,
} from '../../applications/utils/manifest-env.util';
import { healthProbeOf } from '../../applications/utils/manifest-health-probe.util';
import { ownManifest } from '../../applications/utils/own-manifest.util';
import { PullRequestFacts, isBuiltFrom } from '../core/preview-build.core';
import { PreviewWorkflowEntity } from '../entities/preview-workflow.entity';
import {
  PreviewGithubService,
  PreviewRepository,
} from './preview-github.service';
import {
  PreviewSubject,
  PreviewWorkflowsService,
} from './preview-workflows.service';

/** A repository, with the applications of it that previews are set up for. */
export interface PreviewedRepository {
  githubRepositoryId: string;
  repositoryFullName: string;
  applicationIds: string[];
}

const MOST_FOLLOWED = 500;

/**
 * The pull requests of the repositories previews are set up in, as they are on
 * GitHub now. An application stands for its repository: it says which account
 * reads it. Every question throws `GithubUnansweredError` without an answer.
 */
@Injectable()
export class PreviewPullRequestsService {
  /** Of two commits it never changes, and the same two are asked about at every look. */
  private readonly followed = new Map<string, boolean>();

  constructor(
    @InjectRepository(PreviewWorkflowEntity)
    private readonly rows: Repository<PreviewWorkflowEntity>,
    private readonly workflows: PreviewWorkflowsService,
    private readonly github: PreviewGithubService,
  ) {}

  /** By what GitHub calls them, so a new name is the same repository. Asks GitHub nothing. */
  async repositoriesOf(
    applicationIds: string[],
  ): Promise<PreviewedRepository[]> {
    if (!applicationIds.length) return [];
    const setUp = await this.rows.find({
      where: { applicationId: In(applicationIds) },
    });
    const found = new Map<string, PreviewedRepository>();
    for (const { applicationId, githubRepositoryId } of setUp) {
      const subject = await this.usable(applicationId);
      if (!subject) continue;
      const known = found.get(githubRepositoryId) ?? {
        githubRepositoryId,
        repositoryFullName: subject.repository.repositoryFullName,
        applicationIds: [],
      };
      known.applicationIds.push(applicationId);
      found.set(githubRepositoryId, known);
    }
    return [...found.values()];
  }

  async open(applicationId: string): Promise<PullRequestFacts[]> {
    const { repository } = await this.workflows.subject(applicationId);
    return this.github.openPullRequests(repository);
  }

  async find(
    applicationId: string,
    number: number,
  ): Promise<PullRequestFacts | null> {
    const { repository } = await this.workflows.subject(applicationId);
    return this.github.pullRequest(repository, number);
  }

  /** Whether a commit comes after an earlier one, or the history between them was rewritten. Null when GitHub cannot say. */
  async follows(
    applicationId: string,
    commit: string,
    earlier: string,
  ): Promise<boolean | null> {
    const { repository } = await this.workflows.subject(applicationId);
    const key = `${repository.repositoryFullName} ${earlier}...${commit}`;
    const known = this.followed.get(key);
    if (known !== undefined) return known;
    const follows = await this.github.follows(repository, commit, earlier);
    if (follows === null) return null;
    if (this.followed.size >= MOST_FOLLOWED) this.followed.clear();
    this.followed.set(key, follows);
    return follows;
  }

  /** Of these applications of one repository, those a pull request changes. */
  async touched(applicationIds: string[], number: number): Promise<string[]> {
    const subjects = await Promise.all(
      applicationIds.map((id) => this.workflows.subject(id)),
    );
    if (!subjects.length) return [];
    const files = await this.github.changedFiles(
      subjects[0].repository,
      number,
    );
    return subjects
      .filter(
        ({ app }) =>
          !files ||
          isBuiltFrom(files, app.sourceConfig as GitBuildSourceConfig),
      )
      .map(({ app }) => app.id);
  }

  /**
   * What `environments.preview` of its flui.yaml sets, at a commit. `problem`
   * says why a file that may set some was not used.
   */
  async valuesFor(
    applicationId: string,
    commitSha: string,
  ): Promise<{
    values: Record<string, string>;
    /** What the file sets for every deployment, which the source has already. */
    declared: Record<string, string>;
    /** How the file says it is started and looked after. */
    runs: Partial<Pick<ApplicationEntity, 'startCommand' | 'healthProbe'>>;
    problem: string | null;
  }> {
    const { app, repository } = await this.workflows.subject(applicationId);
    const { subPath } = app.sourceConfig as GitBuildSourceConfig;
    const { manifests, partly } = await this.github.manifestsAt(
      repository,
      commitSha,
      subPath ?? '',
    );
    const own = ownManifest(
      manifests.filter((m) => m.application),
      app.name,
      subPath,
      partly,
    );
    if (own?.problem || (!own && partly)) {
      return {
        values: {},
        declared: {},
        runs: {},
        problem: own
          ? `${own.path} is not valid at this commit, so what it sets for previews is left out. ${own.problem}`
          : `The flui.yaml of ${app.name} is not among the files Flui looks through in its repository, so what it may set for previews is left out.`,
      };
    }
    if (!own) return { values: {}, declared: {}, runs: {}, problem: null };
    const plain = new Map(
      normalizeManifestEnv(own.manifest.deploy.env).map((e) => [
        e.name,
        e.value,
      ]),
    );
    const { deploy } = applyPreviewProfile(own.manifest);
    const values = Object.fromEntries(
      normalizeManifestEnv(deploy.env).flatMap(({ name, value }) =>
        typeof value === 'string' && plain.get(name) !== value
          ? [[name, value]]
          : [],
      ),
    );
    const declared = Object.fromEntries(
      [...plain].flatMap(([name, value]) =>
        typeof value === 'string' ? [[name, value]] : [],
      ),
    );
    const runs = {
      startCommand: own.manifest.deploy.startCommand,
      healthProbe: healthProbeOf(
        own.manifest,
      ) as ApplicationEntity['healthProbe'],
    };
    return { values, declared, runs, problem: null };
  }

  /** The repository, for whoever writes on its pull requests. */
  async repositoryOf(applicationId: string): Promise<PreviewRepository> {
    return (await this.workflows.subject(applicationId)).repository;
  }

  /** The repository also where previews are not set up. Null when none of these comes from it. */
  async linkedRepository(
    applicationIds: string[],
    githubRepositoryId: string,
  ): Promise<PreviewRepository | null> {
    for (const id of applicationIds) {
      const repository = await this.workflows.linkedAs(id, githubRepositoryId);
      if (repository) return repository;
    }
    return null;
  }

  /** Also where previews are not set up yet. */
  async findIn(
    applicationIds: string[],
    githubRepositoryId: string,
    number: number,
  ): Promise<PullRequestFacts | null> {
    const repository = await this.linkedRepository(
      applicationIds,
      githubRepositoryId,
    );
    return repository && this.github.pullRequest(repository, number);
  }

  private async usable(applicationId: string): Promise<PreviewSubject | null> {
    try {
      return await this.workflows.subject(applicationId);
    } catch (error) {
      if (error instanceof HttpException) return null;
      throw error;
    }
  }
}
