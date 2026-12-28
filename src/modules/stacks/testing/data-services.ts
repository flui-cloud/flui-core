import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ScheduledJobEntity } from '../../applications/entities/scheduled-job.entity';
import { AppManagementService } from '../../applications/services/app-management.service';
import { ApplicationManifestGeneratorService } from '../../applications/services/application-manifest-generator.service';
import { ApplicationVolumeClaimsService } from '../../applications/services/application-volume-claims.service';
import { VolumePauseLeaseService } from '../../applications/services/volume-pause-lease.service';
import { CatalogInstallEntity } from '../../catalog/entities/catalog-install.entity';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { InfrastructureOperationEntity } from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { MemoryRepository } from '../../sandbox/testing/memory-repository';
import { ComponentRepositoryService } from '../data/component-repository.service';
import { DefinitionsService } from '../data/definitions/definitions.service';
import { InstanceDataService } from '../data/instance-data.service';
import { InstanceJobsService } from '../data/instance-jobs.service';
import { InstancePauseService } from '../data/instance-pause.service';
import { InstanceSavesService } from '../data/instance-saves.service';
import { InstanceSchedulesService } from '../data/instance-schedules.service';
import { InstanceVolumesService } from '../data/instance-volumes.service';
import { AskingPersonService } from '../data/real/asking-person.service';
import { BackupDataService } from '../data/real/backup-data.service';
import { FreshBackupsService } from '../data/real/fresh-backups.service';
import { OpenStopsService } from '../data/real/open-stops.service';
import { OriginalStopCheckService } from '../data/real/original-stop-check.service';
import { OriginalStopService } from '../data/real/original-stop.service';
import { RealCopyService } from '../data/real/real-copy.service';
import { RealDataCheckService } from '../data/real/real-data-check.service';
import { RealDataService } from '../data/real/real-data.service';
import { ArchiveWayService } from '../data/restored/archive-way.service';
import { RestoredDataService } from '../data/restored/restored-data.service';
import { StepPlansService } from '../data/step-plans.service';
import { StepRunnerService } from '../data/step-runner.service';
import { CopyComponentsService } from '../executor/copy-components.service';
import { STACK_ID } from './stack-copy-world';
import type { StackCopyReader } from '../services/stack-copy-reader.service';

/** What works on the data of a copy, temporary or not, over the parts of a test's world. */
export function dataServices({
  mortal,
  repository,
  encryption,
  k8s: cluster,
  reader,
  octokit,
  components,
  management,
  images,
  space,
  autoscaled,
  access,
}: {
  mortal: <T extends object>(name: string, target: T) => T;
  repository: <T extends object>(entity: unknown) => MemoryRepository<T>;
  encryption: object;
  k8s: object;
  reader: StackCopyReader;
  octokit: object;
  components: CopyComponentsService;
  management: Pick<AppManagementService, never>;
  images: object;
  space: object;
  autoscaled: string[];
  access: { refuses: Set<string>; copied: string[][]; into?: object };
}) {
  /** The credentials of the clusters that were asked anything. */
  const through = new Set<string>();
  const k8s = new Proxy(cluster, {
    get(on, name) {
      const value = Reflect.get(on, name, on);
      if (typeof value !== 'function') return value;
      return (kubeconfig: string, ...args: unknown[]) => {
        through.add(kubeconfig);
        return value.call(on, kubeconfig, ...args);
      };
    },
  });
  const generator = new ApplicationManifestGeneratorService(
    encryption as never,
  );
  const stepJobs = new InstanceJobsService(mortal('k8s', k8s) as never);
  /** Whoever asked for data of the original, as they are now. */
  const asking = {
    gone: false,
    asked: [] as string[][],
    keys: [] as object[],
    to: null as object | null,
  };
  const assertMayChange = async (
    _u: unknown,
    action: string,
    app: ApplicationEntity,
  ) => {
    if (access.refuses.has(`${action} ${app.componentName}`)) {
      throw new ForbiddenException(`Not allowed to ${action}`);
    }
  };
  const person = new AskingPersonService(
    {
      find: async (userId: string) => (asking.gone ? null : { userId }),
    } as never,
    {
      assertCanCopyData: async (
        _u: unknown,
        from: ApplicationEntity[],
        to: object,
      ) => {
        if (access.refuses.has('data:copy')) {
          throw new ForbiddenException('You may not copy its data');
        }
        asking.to = to;
        if (!from.length) {
          throw new ForbiddenException('No application was named');
        }
        asking.asked.push(from.map((a) => a.componentName));
      },
      assertCan: assertMayChange,
    } as never,
    new MemoryRepository(asking.keys) as never,
  );
  /** The backups there are of the original, and how the tool that made them answers. */
  const backups = {
    kept: [] as Array<Record<string, any>>,
    moments: false,
    /** Where they are kept, and the addresses it has. */
    at: 'https://s3.example.com',
    answers: ['198.51.100.9'],
    /** Up to when changes were saved, or null when the original does not say. */
    until: null as string | null,
    /** The moments any was opened for. */
    asked: [] as Array<string | undefined>,
  };
  const known = {
    findArtifact: async (id: string) =>
      backups.kept.find((a) => a.id === id) ?? null,
    listDbArtifactsForApp: async (appId: string) =>
      backups.kept
        .filter((a) =>
          [a.applicationId, a.manifestSummary.applicationId].includes(appId),
        )
        .sort((a, b) => b.createdAt - a.createdAt),
  };
  const engines = {
    forEngine: () => ({
      pointInTime: backups.moments,
      ...(backups.moments
        ? {
            buildRestoreEnv: (_app: string, _to: object, at?: Date) => {
              backups.asked.push(at?.toISOString());
              return { FLUI_STORAGE_KEY: 'key-of-the-backups' };
            },
          }
        : {
            dumpReader: async () => ({
              FLUI_STORAGE_KEY: 'key-of-the-backups',
            }),
          }),
      info: async () => {
        if (!backups.until) throw new Error('not running');
        return { newestRecoverable: backups.until };
      },
    }),
  };
  const archives = new ArchiveWayService(
    mortal('k8s', k8s) as never,
    {
      read: async () => ({ addresses: ['203.0.113.7'], unknown: [] }),
    } as never,
  );
  Object.assign(archives, { addressesOf: async () => backups.answers });
  const restored = new RestoredDataService(
    mortal('k8s', k8s) as never,
    stepJobs,
    person,
    known as never,
    {
      findById: async (id: string) => ({
        id,
        endpoint: backups.at,
        bucket: 'kept',
      }),
    } as never,
    engines as never,
    archives,
  );
  /** What backs the original up, and what became of the backups asked of it. */
  const protection = {
    policies: [
      {
        id: 'policy',
        userId: 'owner',
        engine: 'postgres-dump',
        engineClass: 'database',
        enabled: true,
        status: 'active',
        scopeSelector: { applicationIds: [] as string[] },
        destinations: [{ destinationId: 'store', role: 'primary' }],
      },
    ],
    jobs: [] as Array<Record<string, any>>,
    /** What the next look finds; `completed` puts one among those kept. */
    becomes: 'completed',
    /** What the one that is taken is, beside its id and its time. */
    gives: {} as Record<string, any>,
  };
  const settle = (job: Record<string, any>) => {
    if (!['pending', 'running'].includes(job.status)) return;
    job.status = protection.becomes;
    if (job.status !== 'pending') job.startedAt ??= new Date();
    if (!job.status.includes('completed')) return;
    job.artifact = {
      ...protection.gives,
      id: `taken-${protection.jobs.indexOf(job) + 1}`,
      createdAt: new Date(),
    };
    backups.kept.push(job.artifact);
  };
  const fresh = new FreshBackupsService(
    {
      listByCluster: async () => protection.policies,
      primaryDestinationOf: (p: { destinations: object[] }) =>
        p.destinations[0],
    } as never,
    mortal('backup jobs', {
      listByPolicy: async () => protection.jobs,
      findById: async (id: string) => {
        const job = protection.jobs.find((j) => j.id === id);
        if (!job) throw new NotFoundException();
        settle(job);
        return { artifact: null, ...job };
      },
      createOnDemand: async (userId: string, { metadata }: any) => {
        const job = {
          id: `job-${protection.jobs.length + 1}`,
          userId,
          status: 'pending',
          triggerContext: metadata,
        };
        protection.jobs.push(job);
        return job;
      },
    }) as never,
    person,
    restored,
  );
  /** Another copy that has just begun to read the same original. */
  const busy = { sources: false };
  const lease = new VolumePauseLeaseService(mortal('k8s', k8s) as never);
  /** What the history of the original's applications says of it. */
  const history: Array<{ applicationId: string; eventType: string }> = [];
  const copies = {
    find: async (entity: unknown, query: never) =>
      (await repository(entity)?.find(query)) ?? [],
    findOne: async (entity: unknown, query: never) =>
      (await repository(entity)?.findOne(query)) ?? null,
    update: (entity: unknown, where: never, set: never) =>
      repository(entity).update(where, set),
    query: async () => [{ stackId: STACK_ID }],
    transaction: (work: (m: unknown) => unknown) => work(copies),
  };
  const openStops = new OpenStopsService(
    Object.assign(Object.create(repository(ClusterEntity) as object), {
      manager: copies,
    }) as never,
    encryption as never,
    lease,
  );
  const stopCheck = new OriginalStopCheckService(
    { manager: mortal('copies', copies) } as never,
    mortal('k8s', k8s) as never,
    openStops,
  );
  const stops = new OriginalStopService(
    repository(ApplicationEntity) as never,
    repository(InfrastructureOperationEntity) as never,
    lease,
    {
      createAuditEvent: async (event: (typeof history)[number]) =>
        void history.push(event),
    } as never,
    mortal('k8s', k8s) as never,
    stopCheck,
  );
  const copier = new RealCopyService(
    mortal('k8s', k8s) as never,
    encryption as never,
    {
      createQueryRunner: () => ({
        connect: async () => undefined,
        query: async () => [{ held: !busy.sources }],
        release: async () => undefined,
      }),
    } as never,
    {
      open: async () => ({ localPort: 0, dispose: async () => undefined }),
    } as never,
    stops,
  );
  const fromBackups = new BackupDataService(
    restored,
    copier,
    known as never,
    engines as never,
    fresh,
  );
  const runner = new StepRunnerService(
    stepJobs,
    copier,
    new ComponentRepositoryService(
      { getOctokit: async () => octokit } as never,
      reader,
    ),
    space as never,
    generator,
    { ensureSecretForApp: async () => 'pull' } as never,
    images as never,
    k8s as never,
    encryption as never,
  );
  const schedules = new InstanceSchedulesService(
    repository(ScheduledJobEntity) as never,
    mortal('k8s', k8s) as never,
  );
  const pauses = new InstancePauseService(
    mortal('applications', repository(ApplicationEntity)) as never,
    components,
    mortal('management', management) as never,
    {
      reconcile: async (app: ApplicationEntity) =>
        void autoscaled.push(app.componentName),
    } as never,
    mortal('k8s', k8s) as never,
    schedules,
  );
  const volumes = new InstanceVolumesService(
    new ApplicationVolumeClaimsService(k8s as never),
    mortal('k8s', k8s) as never,
  );
  const plans = new StepPlansService(
    new ComponentRepositoryService(
      { getOctokit: async () => octokit } as never,
      reader,
    ),
    repository(ApplicationEntity) as never,
  );
  /** What the brokers of the original are set up with, and what was asked of any. */
  const brokers = { asked: [] as string[], setup: {} as Record<string, any> };
  const definitions = new DefinitionsService(
    repository(ApplicationEntity) as never,
    {
      assertCanCopyData: async (_u: unknown, _from: unknown, to: object) => {
        if (access.refuses.has('data:copy')) {
          throw new ForbiddenException('You may not copy its data');
        }
        access.into = to;
      },
    } as never,
    person,
    new Proxy({} as never, {
      get: (_, call: string) =>
        call === 'then'
          ? undefined
          : mortal('brokers', {
              [call]: async (_k: string, app: ApplicationEntity, got: any) => {
                brokers.asked.push(`${call} ${app.slug}`);
                if (/^(make|open)/.test(call)) brokers.setup[app.slug] = got;
                const answer = brokers.setup[call];
                if (answer instanceof Error) throw answer;
                return answer ?? null;
              },
            } as Record<string, unknown>)[call],
    }),
    encryption as never,
  );
  const data = new InstanceDataService(
    mortal('installs', repository(CatalogInstallEntity)) as never,
    repository(ClusterEntity) as never,
    components,
    plans,
    runner,
    stepJobs,
    pauses,
    volumes,
    new InstanceSavesService(components, runner, pauses, volumes),
    new RealDataService(
      repository(ApplicationEntity) as never,
      repository(ClusterEntity) as never,
      person,
      copier,
      runner,
      stepJobs,
      pauses,
      volumes,
      encryption as never,
      fromBackups,
      fresh,
      stops,
    ),
    copier,
    encryption as never,
    definitions,
    stops,
  );
  const realData = new RealDataCheckService(
    repository(ApplicationEntity) as never,
    repository(ClusterEntity) as never,
    {
      assertCanCopyData: async (
        _u: unknown,
        from: ApplicationEntity[],
        into: object,
      ) => {
        const refused =
          access.refuses.has('data:copy') ||
          from.some((a) => access.refuses.has(`data:copy ${a.componentName}`));
        if (refused) {
          throw new ForbiddenException('You may not copy its data');
        }
        if (!from.length) {
          throw new ForbiddenException('No application was named');
        }
        access.copied.push(from.map((a) => a.id));
        access.into = into;
      },
      assertCan: assertMayChange,
      can: async (_u: unknown, action: string, app: ApplicationEntity) =>
        !access.refuses.has(`${action} ${app.componentName}`),
      assertCanInProject: async (_u: unknown, action: string) => {
        if (access.refuses.has(action)) {
          throw new ForbiddenException(`Not allowed to ${action}`);
        }
      },
    } as never,
    plans,
    copier,
    space as never,
    encryption as never,
    fromBackups,
    stopCheck,
  );
  return {
    data,
    realData,
    backups,
    protection,
    through,
    copier,
    plans,
    busy,
    asking,
    stepJobs,
    schedules,
    brokers,
    definitions,
    lease,
    stops,
    history,
  };
}
