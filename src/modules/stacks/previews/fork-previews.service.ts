import {
  ConflictException,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Not, Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationCategory } from '../../applications/enums/application-category.enum';
import { ApplicationSourceType } from '../../applications/enums/application-source-type.enum';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { orGithubSilent } from '../../preview-builds/preview-errors';
import { PreviewPullRequestsService } from '../../preview-builds/services/preview-pull-requests.service';
import { PreviewWorkflowsService } from '../../preview-builds/services/preview-workflows.service';
import { describeError } from '../../shared/utils/error.util';
import { FORK_HOURS } from '../core/instance-limits.core';
import type { StackDetailResponseDto } from '../dto/stack-response.dto';
import {
  ForkPreviewsPlanDto,
  RemoveForkPreviewsDto,
  SavedForkPreviewsDto,
  SetForkPreviewsDto,
} from '../dto/fork-previews.dto';
import {
  PreviewWorkflowChangeDto,
  PreviewWorkflowDoneDto,
} from '../dto/stack-previews-plan.dto';
import { StackPullRequestEntity } from '../entities/stack-pull-request.entity';
import { StackEntity } from '../entities/stack.entity';
import { FluiRegistryPublisherService } from '../../flui-registry/services/flui-registry-publisher.service';
import {
  MOST_BUILDS_OF_ALL,
  MOST_BUILDS_OF_ONE,
} from '../../preview-builds/services/fork-builds.service';
import { InstanceAddressesService } from '../addresses/instance-addresses.service';
import { StacksService } from '../services/stacks.service';
import { stackNotFound } from '../stack-errors';
import { PreviewPlaceService } from './preview-place.service';
import {
  Component,
  forksNeedOneRepository,
  notSetUp,
} from './preview-settings.core';
import { StackPreviewSettingsService } from './stack-preview-settings.service';
import type { ForkPreviewSettings } from './stack-previews.core';

const NAMES_SHOWN = 5;

const PROTECTS = [
  'Flui gives the build of its code no secret, and asks GitHub for a token that only reads. Its image is published apart, without being run.',
  'Its instance is given no value, password, file, start command, health check or scheduled job of this stack, and shares nothing with it: what its own flui.yaml does not say, it goes without, and Flui names it. It has the size, the ports and the volumes the stack has, and what comes from the catalog runs as the catalog writes it. Its databases start empty, or with the sample data of its own flui.yaml.',
  `It cannot reach the network outside, it is not let ask for privileges on the server, its addresses ask to sign in, and it lasts ${FORK_HOURS} hours at most, with half of the memory and storage other temporary instances may use.`,
];

const TO_TURN_ON =
  'In a private repository, turn on "Run workflows from fork pull requests" in its Actions settings. Without it GitHub does not build these pull requests.';

const doesNot = (cluster: string, room: string) => [
  `Its containers share the system of the servers they run on. Whoever finds a way out of one gets to the servers of ${cluster}, to every application there, and to the passwords and keys kept there.`,
  'What keeps applications apart inside one cluster is not made to hold against that. Only another cluster is.',
  `Anybody who can open a pull request can use the build minutes of the repository and room on ${cluster}, the CPU and the disks of its servers included.`,
  `Their images are kept in the registry of Flui, beside yours. Together they take ${room} there at most. Flui publishes up to ${MOST_BUILDS_OF_ONE} builds of one pull request and ${MOST_BUILDS_OF_ALL} of one application in a day, and somebody who uses all of that keeps the other pull requests of forks waiting.`,
  'Some settings of GitHub undo part of this, and Flui cannot see them. In a private repository, GitHub can be set to give the workflows of forks your secrets, or a token that writes: code of a pull request can then change the repository. Runners of your own would run that code. Leave those off for these repositories.',
];

/** Whether code of other repositories may run for a stack, and where. Only an administrator of the installation says so. */
@Injectable()
export class ForkPreviewsService {
  constructor(
    @InjectRepository(StackEntity)
    private readonly rows: Repository<StackEntity>,
    @InjectRepository(StackPullRequestEntity)
    private readonly followed: Repository<StackPullRequestEntity>,
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    private readonly stacks: StacksService,
    private readonly settings: StackPreviewSettingsService,
    private readonly places: PreviewPlaceService,
    private readonly workflows: PreviewWorkflowsService,
    private readonly pullRequests: PreviewPullRequestsService,
    private readonly registry: FluiRegistryPublisherService,
    private readonly addresses: InstanceAddressesService,
  ) {}

  /** What allowing it would do, and what it would not keep safe. Changes nothing. */
  async plan(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
    { clusterId }: SetForkPreviewsDto,
  ): Promise<ForkPreviewsPlanDto> {
    const { view, stack } = await this.settings.open(user, projectId, stackId);
    const problems: ConflictException[] = [];
    const orProblem = async <T>(work: Promise<T>): Promise<T | null> => {
      try {
        return await work;
      } catch (error) {
        if (!(error instanceof ConflictException)) throw error;
        problems.push(error);
        return null;
      }
    };
    const cluster = await orProblem(this.places.assertApart(stack, clusterId));
    await orProblem(
      this.settings.person(user, stack, clusterId, [
        'create',
        'update',
        'delete',
      ]),
    );
    const adds: PreviewWorkflowChangeDto[] = [];
    for (const { app, name } of (await orProblem(this.ready(view))) ?? []) {
      const file = await orProblem(
        this.workflows.planForks(app.id).catch(orGithubSilent),
      );
      if (file) adds.push({ component: name, ...file });
    }
    return {
      clusterId,
      clusterName: cluster?.name ?? null,
      adds,
      blocked: problems.map((p) => ({
        code: (p.getResponse() as { code: string }).code,
        message: p.message,
      })),
      protects: PROTECTS,
      doesNotProtect: doesNot(
        cluster?.name ?? 'that cluster',
        `${Math.round(this.registry.forkQuotaBytes / 1024 ** 3)} GB`,
      ),
      needs: [
        ...(adds.length ? [TO_TURN_ON] : []),
        ...(cluster && !(await this.addresses.hasSignIn(cluster))
          ? [
              `Install the Flui Auth Proxy on ${cluster.name}. Until then nothing there can ask people to sign in, and a stack with public addresses gets no instance.`,
            ]
          : []),
      ],
      found: [
        ...(cluster ? await this.foundOn(cluster) : []),
        ...(stack.forkPreviews && stack.forkPreviews.clusterId !== clusterId
          ? [
              'Such pull requests run on another cluster now. Their instances stay there until they end or somebody removes them, and get no new commit.',
            ]
          : []),
      ],
    };
  }

  async set(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
    { clusterId, delivery }: SetForkPreviewsDto,
  ): Promise<SavedForkPreviewsDto> {
    const { view, stack } = await this.settings.open(user, projectId, stackId);
    await this.places.assertApart(stack, clusterId);
    const by = await this.settings.person(user, stack, clusterId, [
      'create',
      'update',
      'delete',
    ]);
    const components = await this.ready(view);
    // All of them could be set up, or none is.
    for (const { app } of components) {
      await this.workflows.planForks(app.id).catch(orGithubSilent);
    }
    const changed: PreviewWorkflowDoneDto[] = [];
    for (const { app, name } of components) {
      const { pullRequestUrl } = await this.workflows
        .installForks(app.id, { delivery })
        .catch(orGithubSilent);
      changed.push({
        component: name,
        pullRequestUrl: pullRequestUrl ?? null,
        left: [],
      });
    }
    await this.save(stack, { clusterId, by, at: new Date().toISOString() });
    return { ...(await this.settings.get(user, projectId, stackId)), changed };
  }

  /** Off first: whatever GitHub answers, nothing of a fork is built or made from here on. */
  async unset(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
    { delivery }: RemoveForkPreviewsDto,
  ): Promise<SavedForkPreviewsDto> {
    const { view, stack } = await this.settings.open(user, projectId, stackId);
    if (!(await this.stacks.changeable(user, stack.projectId, stack.id))) {
      throw new ForbiddenException('You are not allowed to change this stack.');
    }
    await this.save(stack, null);
    const changed: PreviewWorkflowDoneDto[] = [];
    for (const { app, name } of await this.settings.componentsOf(view)) {
      const known = await this.workflows.leftovers(app.id);
      if (!known?.forksPath) continue;
      const file = `${known.forksPath} in ${known.repository}`;
      const done = { component: name, pullRequestUrl: null as string | null };
      try {
        const { pullRequestUrl, left } = await this.workflows.removeForks(
          app.id,
          { delivery },
        );
        changed.push({
          ...done,
          pullRequestUrl: pullRequestUrl ?? null,
          left: left ? [file] : [],
        });
      } catch (error) {
        changed.push({ ...done, left: [`${file}: ${describeError(error)}`] });
      }
    }
    return { ...(await this.settings.get(user, projectId, stackId)), changed };
  }

  private async save(
    stack: StackEntity,
    forkPreviews: ForkPreviewSettings | null,
  ): Promise<void> {
    const { affected } = await this.rows.update(
      { id: stack.id, deletedAt: IsNull() },
      { forkPreviews: forkPreviews as never },
    );
    if (!affected) throw stackNotFound();
    // What stood in the way may not any more.
    await this.followed.update({ stackId: stack.id }, { retryAt: null });
  }

  /** The components whose own pull requests Flui builds already. */
  private async ready(view: StackDetailResponseDto): Promise<Component[]> {
    const components = await this.settings.componentsOf(view);
    const repositories = await this.pullRequests.repositoriesOf(
      components.map(({ app }) => app.id),
    );
    const known = new Set(repositories.flatMap((r) => r.applicationIds));
    const ready = components.filter(({ app }) => known.has(app.id));
    if (!ready.length) throw notSetUp();
    // One pull request has to build all of them, or no instance is ever made.
    const apart = components.filter(
      ({ app }) =>
        app.sourceType === ApplicationSourceType.GIT_BUILD &&
        !known.has(app.id),
    );
    if (repositories.length > 1 || apart.length) {
      throw forksNeedOneRepository(
        repositories.map((r) => r.repositoryFullName),
        apart.map(({ name }) => name),
      );
    }
    return ready;
  }

  /** Facts, for whoever decides. Flui does not say whether they are acceptable. */
  private async foundOn(cluster: ClusterEntity): Promise<string[]> {
    const others = await this.applications.find({
      where: {
        clusterId: cluster.id,
        category: Not(ApplicationCategory.SYSTEM),
        stackInstanceId: IsNull(),
        deletedAt: IsNull(),
      },
      select: { id: true, name: true },
      order: { name: 'ASC' },
    });
    const names = others.slice(0, NAMES_SHOWN).map((a) => a.name);
    const more = others.length - names.length;
    const found = others.length
      ? [
          `${others.length === 1 ? 'Another application runs' : `${others.length} other applications run`} on ${cluster.name}: ${names.join(', ')}${more ? ` and ${more} more` : ''}.`,
        ]
      : [];
    try {
      for (const provider of await this.places.keysOn(cluster)) {
        found.push(
          `${cluster.name} keeps the key Flui uses for domains at ${provider}. Whoever gets to its servers can use it for everything that key opens there.`,
        );
      }
    } catch {
      found.push(
        `Flui could not see whether ${cluster.name} keeps a key of a provider.`,
      );
    }
    return found;
  }
}
