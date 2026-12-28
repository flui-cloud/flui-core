import { ApplicationEntity } from '../../applications/entities/application.entity';
import { USER_KIND, UserEntity } from '../../auth/entities/user.entity';
import { PreviewBuildStatus } from '../../preview-builds/core/preview-build.core';
import { PreviewBuildEntity } from '../../preview-builds/entities/preview-build.entity';
import { PreviewWorkflowEntity } from '../../preview-builds/entities/preview-workflow.entity';
import { PreviewBuildsService } from '../../preview-builds/services/preview-builds.service';
import { ForkBuildsService } from '../../preview-builds/services/fork-builds.service';
import { PreviewGithubService } from '../../preview-builds/services/preview-github.service';
import { PreviewPullRequestsService } from '../../preview-builds/services/preview-pull-requests.service';
import { FakeGithub, shaOf } from '../../preview-builds/testing/fake-github';
import { workflowMissing } from '../../preview-builds/preview-errors';
import {
  MemoryRepository,
  matches,
} from '../../sandbox/testing/memory-repository';
import { StackInstanceState } from '../core/stack-instance-state.core';
import { StackInstanceEntity } from '../entities/stack-instance.entity';
import { StackPullRequestEntity } from '../entities/stack-pull-request.entity';
import { StackEntity } from '../entities/stack.entity';
import { ActingPersonService } from '../previews/acting-person.service';
import { PreviewCommentsService } from '../previews/preview-comments.service';
import { PreviewCopiesService } from '../previews/preview-copies.service';
import { PreviewRoundsService } from '../previews/preview-rounds.service';
import {
  PREVIEWS_OFF,
  StackPreviewSettings,
} from '../previews/stack-previews.core';
import { StackPreviewsService } from '../previews/stack-previews.service';
import { InstanceWorkRepository } from '../repositories/instance-work.repository';
import { instanceLeaving, stackConflict } from '../stack-errors';

export const ANNA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const BRUNO = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
export const SHOP = 'stack-shop';
export const CLUSTER = 'c1';

/** What the row services ask of a query builder: an insert that gives way, and an update of what is free. */
class LockableRepository<
  T extends { id: string; lockToken?: string; lockExpiresAt?: Date },
> extends MemoryRepository<T> {
  constructor(private readonly unique: (row: Partial<T>) => object) {
    super();
  }

  // What was read stays as it was, as with a database.
  override findOne = async (query: any): Promise<T | null> => {
    const found = (await this.find(query))[0];
    return found ? { ...found } : null;
  };

  createQueryBuilder = () => ({
    insert: () => ({
      values: (row: Partial<T>) => ({
        orIgnore: () => ({
          execute: async () => {
            const same = this.unique(row) as Record<string, unknown>;
            if (!this.rows.some((r) => matches(r, same)))
              await this.save(this.create(row));
          },
        }),
      }),
    }),
    update: () => ({
      set: (set: Partial<T>) => ({
        where: (_: string, { id, token }: { id: string; token?: string }) => {
          const run = (free: (r: T) => boolean) => async () => {
            const row = this.rows.find((r) => r.id === id && free(r));
            if (row) Object.assign(row, set);
            return { affected: row ? 1 : 0 };
          };
          return {
            andWhere: () => ({
              execute: run(
                (r) => !r.lockExpiresAt || r.lockExpiresAt < new Date(),
              ),
            }),
            execute: run((r) => r.lockToken === token),
          };
        },
      }),
    }),
  });
}

const fluiYaml = (name: string, preview: Record<string, string>) =>
  [
    'apiVersion: flui.cloud/v1beta1',
    'kind: Application',
    'metadata:',
    `  name: ${name}`,
    'deploy:',
    '  port: 3000',
    '  env:',
    '    LOG_LEVEL: info',
    'environments:',
    '  preview:',
    '    env:',
    ...Object.entries(preview).map(([k, v]) => `      ${k}: "${v}"`),
  ].join('\n');

/**
 * A stack of three applications: two folders of `acme/shop`, and one of
 * `acme/site`. GitHub, the builds and the rounds are the real services over a
 * GitHub that answers in its own shapes; the instances are rows whose state a
 * test moves, since what makes them has tests of its own.
 */
export function previewsWorld(settings: Partial<StackPreviewSettings> | null) {
  const github = {
    shop: new FakeGithub(42, 'acme/shop'),
    site: new FakeGithub(43, 'acme/site'),
  };
  const app = (id: string, repo: string, subPath?: string, stackId = SHOP) => ({
    id,
    name: id,
    componentName: id,
    slug: id,
    stackId,
    repo,
    sourceConfig: { type: 'git_build', subPath },
  });
  const apps = new MemoryRepository<ReturnType<typeof app>>([
    app('api', 'shop', 'api'),
    app('web', 'shop', 'web'),
    app('site', 'site'),
  ]);
  const workflows = new MemoryRepository<Partial<PreviewWorkflowEntity>>(
    apps.rows.map((a) => ({
      applicationId: a.id,
      githubRepositoryId: String(github[a.repo as 'shop'].id),
      registryHost: 'registry.example.test',
      forks: false,
    })),
  );
  const subject = async (id: string) => {
    const found = apps.rows.find((a) => a.id === id);
    if (!workflows.rows.some((w) => w.applicationId === id)) {
      throw workflowMissing(id, 'its repository has no preview workflow.');
    }
    const { fullName, id: githubId } = github[found.repo as 'shop'];
    const [owner, repositoryName] = fullName.split('/');
    return {
      app: found,
      repository: {
        userId: 'u',
        owner,
        repositoryName,
        repositoryFullName: fullName,
        githubId: String(githubId),
      },
      workflow: {
        ...workflows.rows.find((w) => w.applicationId === id),
        branch: 'main',
        imageName: `registry.example.test/apps/${found.id}-previews`,
        automatic: false,
      },
    };
  };
  const githubService = new PreviewGithubService({
    getOctokit: async () => {
      // Each call says which repository it is about.
      const kits = {
        shop: github.shop.octokit(),
        site: github.site.octokit(),
      };
      const route = (group: string) =>
        new Proxy(
          {},
          {
            get: (_, name: string) => (asked: { repo: string }) =>
              (kits as any)[asked.repo][group][name](asked),
          },
        );
      return Object.fromEntries(
        ['repos', 'pulls', 'git', 'actions', 'issues'].map((g) => [
          g,
          route(g),
        ]),
      );
    },
  } as never);
  /** The flui.yaml of an application, at every commit or at one of its own. */
  const says = (
    id: string,
    preview: Record<string, string>,
    { commit, text }: { commit?: string; text?: string } = {},
  ) => {
    const { repo, sourceConfig } = apps.rows.find((a) => a.id === id);
    const path = [sourceConfig.subPath, 'flui.yaml'].filter(Boolean).join('/');
    const files = {
      [path]: text ?? fluiYaml(id, preview),
    };
    const { files: all, filesAt } = github[repo as 'shop'];
    if (commit) filesAt.set(commit, files);
    else Object.assign(all, files);
  };
  const linkedAs = async (id: string, githubId: string) => {
    const { repo } = apps.rows.find((a) => a.id === id);
    const { fullName, id: is } = github[repo as 'shop'];
    const [owner, repositoryName] = fullName.split('/');
    return String(is) === githubId
      ? { userId: 'u', owner, repositoryName, repositoryFullName: fullName }
      : null;
  };
  const pullRequests = new PreviewPullRequestsService(
    workflows as never,
    { subject, linkedAs } as never,
    githubService,
  );
  const LIVE = [
    PreviewBuildStatus.REQUESTED,
    PreviewBuildStatus.BUILDING,
    PreviewBuildStatus.READY,
  ];
  const buildRows = new LockableRepository<PreviewBuildEntity>(
    ({ applicationId, commitSha }) => ({ applicationId, commitSha }),
  );
  const buildOnce = buildRows.createQueryBuilder;
  Object.assign(buildRows, {
    createQueryBuilder: () => {
      const { insert, ...rest } = buildOnce();
      return {
        ...rest,
        insert: () => ({
          values: (row: Partial<PreviewBuildEntity>) => ({
            orIgnore: () => ({
              execute: async () => {
                const taken = buildRows.rows.some(
                  (b) =>
                    b.applicationId === row.applicationId &&
                    b.commitSha === row.commitSha &&
                    b.fork === row.fork &&
                    LIVE.includes(b.status),
                );
                if (!taken)
                  await buildRows.save(
                    buildRows.create({ attempts: 0, ...row }),
                  );
              },
            }),
          }),
        }),
      };
    },
  });
  const releases = new MemoryRepository<object>();
  const builds = new PreviewBuildsService(
    buildRows as never,
    releases as never,
    { subject } as never,
    githubService,
    {
      look: async (_: unknown, ref: string) => ({
        state: 'there',
        digest: `sha256:${shaOf(ref).padEnd(64, '0')}`,
      }),
      cleanUp: async () => 0,
    } as never,
    new ForkBuildsService(
      { findOne: async () => stack } as never,
      githubService,
      buildRows as never,
      { repositorySizeBytes: async () => 0 } as never,
      { forkQuotaBytes: 5 * 1024 ** 3 } as never,
    ),
  );
  Object.assign(builds, { tidy: async () => 0 });

  const users = new MemoryRepository<Partial<UserEntity>>(
    [ANNA, BRUNO].map((id) => ({
      id,
      email: `${id}@example.org`,
      name: id,
      kind: USER_KIND.PERSON,
      isAdmin: id === BRUNO,
    })),
  );
  const allowed = new Set([ANNA, BRUNO]);
  const limit = { blocked: [] as { code: string; message: string }[] };
  const instances = new MemoryRepository<StackInstanceEntity>();
  const calls: string[] = [];
  const removed: string[] = [];
  const byKey = (stackId: string, originKey: string) =>
    instances.rows.find(
      (i) =>
        i.stackId === stackId && i.originKey === originKey && !i.cleaningSince,
    );
  /** What a rehearsal of the copy finds, and what it was asked with. */
  const rehearsal = {
    refused: [] as Array<{ component: string; field: string; reason: string }>,
    copiedAsIs: [] as object[],
    toConfirm: [] as object[],
    needed: [] as object[],
    shared: [] as Array<{ name: string }>,
    asked: [] as object[],
    forks: [] as object[],
  };
  const service = {
    refuses: null as Error | null,
    /** What the stack says of its instances and does not hold for a new one. */
    notes: [] as string[],
    create: async (user: { userId: string }, input: any) => {
      calls.push(`create ${input.originKey}`);
      if (service.refuses) throw service.refuses;
      const known = byKey(input.stackId, input.originKey);
      if (known) return { instance: known, created: false, notes: [] };
      const instance = await instances.save(
        instances.create({
          ...input,
          state: StackInstanceState.REQUESTED,
          expiresAt: input.expiresAt ?? new Date('2027-01-31T18:00:00Z'),
          requestedBy: user.userId,
          generation: 1,
        }),
      );
      return { instance, created: true, notes: service.notes };
    },
    update: async (
      user: { userId: string },
      _p: string,
      id: string,
      v: any,
      { startsOver = false, throwsAway = false } = {},
    ) => {
      calls.push(
        `update ${v.map((x: any) => x.component)} as ${user.userId}${throwsAway ? ' with new data' : ''}`,
      );
      if (service.refuses) throw service.refuses;
      const instance = instances.rows.find((i) => i.id === id);
      if (instance.cleaningSince) throw instanceLeaving();
      if (
        instance.state === StackInstanceState.NEEDS_CHECK &&
        !startsOver &&
        !throwsAway
      ) {
        throw stackConflict('STACK_INSTANCE_DATA_UNCERTAIN', 'half changed');
      }
      const changed = v.map((x: any) => x.component);
      Object.assign(instance, {
        ...(startsOver ? { dataWanted: { again: { from: 'empty' } } } : {}),
        generation: instance.generation + 1,
        state: StackInstanceState.PREPARING,
        versions: [
          ...instance.versions.filter((x) => !changed.includes(x.component)),
          ...v,
        ],
      });
      return instance;
    },
  };
  /** Gone by hand, by its end, or because its pull request closed: all look the same from here. */
  const woken: string[] = [];
  const goes = (id: string) => {
    const instance = instances.rows.find((i) => i.id === id);
    instance.state = StackInstanceState.REMOVING;
    instance.cleaningSince = new Date();
  };

  const stack = {
    id: SHOP,
    projectId: 'p1',
    clusterId: CLUSTER,
    name: 'Shop',
    slug: 'shop',
    cloning: false,
    previews: settings && {
      ...PREVIEWS_OFF,
      by: ANNA,
      since: settings.create
        ? new Date(Date.now() - 60_000).toISOString()
        : null,
      ...settings,
    },
  } as unknown as StackEntity;
  const stacks = new MemoryRepository<StackEntity>([stack]);
  const rows = new LockableRepository<StackPullRequestEntity>(
    ({ stackId, githubRepositoryId, number }) => ({
      stackId,
      githubRepositoryId,
      number,
    }),
  );
  const people = new ActingPersonService(users as never);
  const copies = new PreviewCopiesService(
    apps as never,
    {
      foresee: async (_u: unknown, _p: string, _s: string, asked: any) => {
        rehearsal.asked.push(asked.answers);
        if (asked.fork) rehearsal.forks.push(asked.fork);
        return {
          snapshot: {},
          remap: { clashes: [], ...rehearsal },
          left: asked.fork ? ['scheduled job nightly of "api"'] : [],
        };
      },
    } as never,
    pullRequests,
  );
  /** What is wrong with the cluster forks run on, when something is. */
  const places = {
    refuses: null as Error | null,
    asked: [] as string[],
    assertApart: async (_: unknown, clusterId: string) => {
      places.asked.push(clusterId);
      if (places.refuses) throw places.refuses;
      return { id: clusterId, name: 'Apart' };
    },
    assertReady: async (clusterId: string) => ({ id: clusterId }),
    keysOn: async () => [] as string[],
  };
  const access = {
    canOnInstance: async ({ userId }: { userId: string }) =>
      allowed.has(userId),
  };
  const admission = {
    foresee: async () => limit,
    limitsOf: async () => ({ maxHours: 168 }),
  };
  const asked = {
    /** Right before a removal is asked for. */
    before: () => undefined as void,
    removes: (id: string) => {
      removed.push(id);
      goes(id);
    },
  };
  /** Whether it has to stay, asleep, for its last backup. */
  const leaving = { stays: false, asked: [] as Date[] };
  /** A second one of these is a second copy of the API. */
  const copy = () => {
    const states = {
      requestRemoval: async (id: string) => {
        asked.before();
        asked.removes(id);
        return true;
      },
      dataOf: async (id: string) =>
        instances.rows.find((i) => i.id === id)?.data ?? null,
    };
    const work = new InstanceWorkRepository(instances as never);
    const comments = new PreviewCommentsService(
      rows as never,
      work,
      states as never,
      {
        published: async ([id]: string[]) =>
          new Map([[id, [{ component: 'api', url: 'https://api.test' }]]]),
      } as never,
      pullRequests,
      githubService,
      apps as never,
    );
    const previews = new StackPreviewsService(
      rows as never,
      apps as never,
      instances as never,
      work,
      service as never,
      states as never,
      { now: async () => undefined } as never,
      admission as never,
      access as never,
      people,
      builds,
      pullRequests,
      stacks as never,
      copies,
      comments,
      {
        wakeUp: async (live: { id: string }) => {
          woken.push(live.id);
        },
      } as never,
      places as never,
      {
        leave: async (live: { id: string }, due: Date) => {
          leaving.asked.push(due);
          return !leaving.stays && states.requestRemoval(live.id);
        },
      } as never,
    );
    const rounds = new PreviewRoundsService(
      stacks as never,
      rows as never,
      apps as never as ApplicationEntity as never,
      previews,
      builds,
      pullRequests,
    );
    return { previews, rounds };
  };
  const { previews, rounds } = copy();
  Object.assign(rows, { manager: {} });

  const live = () => instances.rows.filter((i) => !i.cleaningSince);
  const running = (instance = live()[0]) =>
    Object.fromEntries(
      instance.versions.map((v) => [v.component, v.commit ?? v.from]),
    );
  /** What was asked for came to an end well, as the executor would leave it. */
  const settled = () =>
    live().forEach((i) => (i.state = StackInstanceState.READY));
  /** GitHub ends its builds, and two rounds go by: one reads them, one acts. */
  const builtNow = async (conclusion = 'success') => {
    for (const g of Object.values(github)) g.finish(conclusion);
    await rounds.run();
    await rounds.run();
  };
  const row = (number = 1) => rows.rows.find((r) => r.number === number);
  return {
    github,
    apps,
    workflows,
    builds,
    buildRows,
    pullRequests,
    says,
    githubService,
    users,
    allowed,
    limit,
    rehearsal,
    instances,
    service,
    calls,
    removed,
    states: asked,
    leaving,
    goes,
    woken,
    stack,
    stacks,
    rows,
    people,
    copies,
    previews,
    rounds,
    copy,
    live,
    running,
    settled,
    builtNow,
    row,
    places,
  };
}
