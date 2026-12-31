import { ApplicationEntity } from '../../applications/entities/application.entity';
import { USER_KIND, UserEntity } from '../../auth/entities/user.entity';
import { PreviewBuildStatus } from '../../preview-builds/core/preview-build.core';
import { PreviewBuildEntity } from '../../preview-builds/entities/preview-build.entity';
import { ForkBuildsService } from '../../preview-builds/services/fork-builds.service';
import { PreviewPullRequestsService } from '../../preview-builds/services/preview-pull-requests.service';
import { shaOf } from '../../preview-builds/testing/fake-github';
import { wirePreviewBuilds } from '../../preview-builds/testing/wire-preview-builds';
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
import { InstanceWorkRepository } from '../repositories/instance-work.repository';
import { instanceLeaving, stackConflict } from '../stack-errors';
import { LockableRepository } from './lockable-repository';
import { SHOP, previewsGithub } from './previews-github-world';
import { wireStackPreviews } from './wire-previews';

export { SHOP } from './previews-github-world';

export const ANNA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const BRUNO = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
export const CLUSTER = 'c1';

/**
 * A stack of three applications: two folders of `acme/shop`, and one of
 * `acme/site`. GitHub, the builds and the rounds are the real services over a
 * GitHub that answers in its own shapes; the instances are rows whose state a
 * test moves, since what makes them has tests of its own.
 */
export function previewsWorld(settings: Partial<StackPreviewSettings> | null) {
  const { github, apps, workflows, subject, linkedAs, githubService, says } =
    previewsGithub();
  const pullRequests = new PreviewPullRequestsService(
    workflows as never,
    { subject, linkedAs } as never,
    githubService,
  );
  const unfinished = new Set([
    PreviewBuildStatus.REQUESTED,
    PreviewBuildStatus.BUILDING,
    PreviewBuildStatus.READY,
  ]);
  const buildRows = new LockableRepository<PreviewBuildEntity>(
    (held, row) =>
      held.applicationId === row.applicationId &&
      held.commitSha === row.commitSha &&
      held.fork === row.fork &&
      unfinished.has(held.status),
    { attempts: 0 },
  );
  const releases = new MemoryRepository<object>();
  const builds = wirePreviewBuilds(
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
      {
        startsOver = false,
        throwsAway = false,
        checkedAt = null as number | null,
      } = {},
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
        !throwsAway &&
        instance.generation !== checkedAt
      ) {
        throw stackConflict('STACK_INSTANCE_DATA_UNCERTAIN', 'half changed');
      }
      const changed = new Set(v.map((x: any) => x.component));
      Object.assign(instance, {
        ...(startsOver ? { dataWanted: { again: { from: 'empty' } } } : {}),
        generation: instance.generation + 1,
        state: StackInstanceState.PREPARING,
        versions: [
          ...instance.versions.filter((x) => !changed.has(x.component)),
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
    (held, { stackId, githubRepositoryId, number }) =>
      matches(held, { stackId, githubRepositoryId, number }),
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
    notReady: null as Error | null,
    assertReady: async (clusterId: string) => {
      if (places.notReady) throw places.notReady;
      return { id: clusterId };
    },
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
    const previews = wireStackPreviews(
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
      { settle: async () => undefined } as never,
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
