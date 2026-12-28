import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import type { ApplicationEntity } from '../../../applications/entities/application.entity';
import type { DumpFamily } from '../../../backups/services/logical-dump.util';
import { withAdvisoryLock } from '../../../common/leadership/advisory-lock';
import { DATA_JOB_LABEL } from '../../../infrastructure/egress/egress-policy.core';
import { KubernetesService } from '../../../infrastructure/shared/services/kubernetes.service';
import { factsOf } from '../../core/data-keys.core';
import { buildCopyWayIn } from '../../core/instance-space.manifest';
import type { SnapshotComponent } from '../../core/stack-snapshot.core';
import { rowOf } from '../../executor/copy-components.service';
import { CannotGoOnError } from '../../executor/executor-errors';
import type { DataWork } from '../data-work';
import type { DataRun, InstanceData } from '../instance-data.core';
import { StepJob, jobName, tellable } from '../step-job.core';
import { engineOf, familyOf } from '../step-scripts.core';
import { GOES_AFTER_SECONDS, NOTICES_WHO_IS_GONE } from './copy-job.core';
import { OriginalSecretsService } from './original-secrets.service';
import {
  OriginalLookService,
  portFor,
  readFrom,
} from './original-look.service';
import { EngineCopyService } from './engine-copy.service';
import { VolumeCopyService, type VolumesOf } from './volume-copy.service';
import {
  CopyInto,
  CopyJob,
  OwnDatabase,
  copyEnv,
  copyFiles,
  factsIn,
  whyNotCopied,
} from './copy-scripts.core';
import { saidIn } from './engines/engine-copy';
import { removeCopy } from './copy-traces';
import { copiesVolumes, engineCopyOf } from './engines/engines.core';
import {
  LIST_KEYS,
  MEILISEARCH_COPY,
  keysInCopy,
} from './engines/meilisearch.core';
import { VOLUMES_PORT, leadsBack } from './engines/volume.core';
import {
  receiverName,
  receiverOf,
  receiverService,
} from './engines/volume-jobs.core';
import { OriginalStopService } from './original-stop.service';
import { rootIn, signInTo } from './sign-in.core';
import { mostThatFits, sizeLabel, volumeBytesOf } from './real-data.core';

export { notSearched } from './secret-search.core';
export type { VolumesOf } from './volume-copy.service';

/** A number is no reason to whoever reads it. */
const inWords = (ended: string): string => {
  const code = /^It ended with code (\S+)\.$/.exec(ended)?.[1];
  if (!code) return ended;
  return code === '137'
    ? 'Copying it used all the memory it may have and was stopped.'
    : `The copy stopped for a reason Flui does not recognise (code ${code}). Ask again. If it ends the same way, leave this data out.`;
};

/**
 * Brings the data of a database into the one of an instance, in one go. The
 * job runs next to the original, where its password is already, so that
 * neither the password nor a way to the original ever enters the instance.
 */
@Injectable()
export class RealCopyService {
  constructor(
    private readonly k8s: KubernetesService,
    @InjectDataSource() private readonly db: DataSource,
    private readonly stops: OriginalStopService,
    private readonly secrets: OriginalSecretsService,
    private readonly originals: OriginalLookService,
    private readonly volumes: VolumeCopyService,
    private readonly engines: EngineCopyService,
  ) {}

  look(
    ...asked: Parameters<OriginalLookService['look']>
  ): ReturnType<OriginalLookService['look']> {
    return this.originals.look(...asked);
  }

  searchedFor(
    ...asked: Parameters<OriginalSecretsService['searchedFor']>
  ): ReturnType<OriginalSecretsService['searchedFor']> {
    return this.secrets.searchedFor(...asked);
  }

  valuesOf(app: ApplicationEntity): Map<string, string> {
    return this.secrets.valuesOf(app);
  }

  async jobFor(
    w: DataWork,
    run: DataRun,
    component: SnapshotComponent,
    source: ApplicationEntity,
    volumes?: VolumesOf,
  ): Promise<StepJob> {
    const engine = engineCopyOf(source);
    if (volumes && engine?.wholeVolumes) {
      return this.volumes.volumeJob(w, run, component, source, engine, volumes);
    }
    if (engine)
      return this.engines.engineJob(w, run, component, source, engine);
    const { family, target } = await this.originals.sourceOf(
      w.kubeconfig,
      source,
      component.label,
    );
    const { container, image, namespace } = target;
    const job = {
      id: run.id,
      ...this.fillable(w, component),
      ha: !!source.databaseHa,
      from: readFrom(source),
    };
    return {
      run,
      namespace,
      files: copyFiles(family, job),
      env: copyEnv(job, target),
      pod: {
        containers: [
          {
            name: container,
            env: target.env as Array<{ name: string }>,
            envFrom: target.envFrom,
          },
        ],
        imagePullSecrets: target.imagePullSecrets,
        tolerations: target.tolerations,
        automountServiceAccountToken: false,
        enableServiceLinks: false,
        securityContext: NOTICES_WHO_IS_GONE,
      },
      container,
      image,
      small: true,
      goesAfterSeconds: GOES_AFTER_SECONDS,
    };
  }

  /** The database of the copy, as what fills it has to know it. */
  fillable(w: DataWork, component: SnapshotComponent): Omit<CopyJob, 'id'> {
    const app = rowOf(component, w.work);
    return {
      into: this.into(w, app, familyOf(engineOf(app)), component.label),
      mostBytes: mostThatFits(volumeBytesOf(app.volumes)),
      own: this.ownDatabase(w, component),
    };
  }

  /** Whether what is loaded into it can be measured on the way: MariaDB tells it to root alone. */
  isMeasurable(app: ApplicationEntity): boolean {
    return familyOf(engineOf(app))?.name !== 'mariadb' || !!this.rootOf(app);
  }

  private rootOf(app: ApplicationEntity): string | undefined {
    return rootIn(this.secrets.valuesOf(app));
  }

  /** The keys the applications of the instance sign in with, by those of the original. Empty where they are new already. */
  async keysChanged(
    w: DataWork,
    copy: ApplicationEntity,
    source: ApplicationEntity,
  ): Promise<Map<string, string>> {
    if (engineCopyOf(source) !== MEILISEARCH_COPY) return new Map();
    const said = await this.k8s.execInPod(
      w.kubeconfig,
      w.namespace,
      `flui-app-id=${copy.id}`,
      copy.slug,
      ['sh', '-c', LIST_KEYS],
    );
    const master = (app: ApplicationEntity) =>
      this.secrets.valuesOf(app).get('MEILI_MASTER_KEY');
    return keysInCopy(said.trim().split('\n'), {
      original: master(source),
      copy: master(copy),
    });
  }

  /** Lets this one job reach this one database, and nothing else in. */
  async open(w: DataWork, run: DataRun, app: ApplicationEntity): Promise<void> {
    const to = run.receives
      ? {
          podLabels: { [DATA_JOB_LABEL]: receiverOf(run) },
          port: VOLUMES_PORT,
        }
      : {
          podLabels: { 'flui-app-id': app.id },
          port: portFor(app, engineCopyOf(app) ?? familyOf(engineOf(app))),
        };
    await this.k8s.applyManifest(
      w.kubeconfig,
      buildCopyWayIn(w.namespace, { run: run.id, from: run.place, ...to }),
    );
    if (!run.receives) return;
    const clone = w.held.kind === 'clone' ? w.held.id : undefined;
    await this.k8s.applyManifest(
      w.kubeconfig,
      JSON.stringify(receiverService(w.namespace, run, clone)),
    );
  }

  /**
   * Why what was copied is not kept all the same. A temporary instance reaches
   * nothing of the original, and a permanent copy is let out once it is ready.
   */
  whyNotKept(
    app: ApplicationEntity,
    log: string,
    { kind }: DataWork['held'],
  ): string | null {
    const engine = engineCopyOf(app);
    // Its last word is that all of it is there, and the ones before what was left out or found.
    if (saidIn(log, 'DONE') !== 'yes' || (engine && !engine.howMuch(log))) {
      return 'The copy ended, and what it said of itself could not be read, so it is not known what it holds and it was not kept. Ask again.';
    }
    const leads = kind === 'clone' && copiesVolumes(app) && leadsBack(log);
    return leads
      ? `${leads}. A permanent copy could use the data of the original with that, so its files were not kept. Start them empty, or copy them into a temporary instance, which reaches nothing of the original.`
      : null;
  }

  /** What went wrong while it was copied, never with a word of what was in it. */
  whyNot(app: ApplicationEntity, log: string, ended: string): string {
    const engine = engineCopyOf(app);
    const why = engine ? engine.whyNot(log) : whyNotCopied(log, '');
    return why || inWords(ended);
  }

  /** Of a copy, how much there was: its output could name what is in the data. */
  howMuch(app: ApplicationEntity, log: string, secrets: string[] = []): string {
    const engine = engineCopyOf(app);
    // Hidden first, a secret that is a word of these lines would hide what they say.
    if (engine) {
      const said = engine.howMuch(log);
      return engine.wholeVolumes ? said : tellable(said, secrets);
    }
    const facts = factsIn(log);
    return facts
      ? `Database "${tellable(facts.database, secrets)}": ${facts.tables} tables, ${sizeLabel(facts.bytes)}.`
      : '';
  }

  /**
   * One at a time in the space of an original, whoever asked: each reads a
   * whole database. When another is at it nothing is done, and the next pass
   * asks again. `own` are the runs of this copy, which may be there already.
   */
  async inTurn(
    kubeconfig: string,
    { clusterId, k8sNamespace: space }: ApplicationEntity,
    own: string[],
    start: () => Promise<void>,
  ): Promise<void> {
    await withAdvisoryLock(
      this.db,
      `stack-data-copy:${clusterId}:${space}`,
      async () => {
        if (!(await this.isBusy(kubeconfig, space, own))) await start();
      },
    );
  }

  private async isBusy(
    kubeconfig: string,
    space: string,
    own: string[],
  ): Promise<boolean> {
    const jobs = await this.k8s.listResourcesOrThrow(
      kubeconfig,
      'Job',
      DATA_JOB_LABEL,
      space,
    );
    return jobs.some(
      ({ metadata, status }) =>
        !own
          .flatMap((id) => [id, receiverOf({ id })])
          .includes(metadata?.labels?.[DATA_JOB_LABEL]) &&
        !(status?.conditions ?? []).some(
          (c: { type: string; status: string }) =>
            ['Complete', 'Failed'].includes(c.type) && c.status === 'True',
        ),
    );
  }

  /** True once nothing of it is left next to the original, nor its way in, and the original runs again if it was stopped for it. Throws when the cluster does not answer. */
  async close(
    kubeconfig: string,
    namespace: string,
    data: Pick<InstanceData, 'runs' | 'real'>,
  ): Promise<boolean> {
    let left = (await this.stops.giveBack(kubeconfig, data)) ? 0 : 1;
    for (const run of data.runs) {
      if (run.kind !== 'copy' || run.closed) continue;
      const at = { id: run.id, from: run.place, to: namespace };
      left += (await removeCopy(this.k8s, kubeconfig, at)) ? 0 : 1;
      if (run.receives) left += await this.dismiss(kubeconfig, namespace, run);
    }
    return left === 0;
  }

  /** What took in the files, which holds the volumes of the copy until it is gone. How much of it is left. */
  private async dismiss(
    kubeconfig: string,
    namespace: string,
    run: DataRun,
  ): Promise<number> {
    const id = receiverOf(run);
    const name = jobName({ kind: run.kind, id });
    for (const [kind, called] of [
      ['Service', receiverName(run)],
      ['Job', name],
      ['Secret', name],
    ]) {
      await this.k8s.deleteResource(kubeconfig, kind, called, namespace);
    }
    const pods = await this.k8s.listPodsByLabel(
      kubeconfig,
      namespace,
      `${DATA_JOB_LABEL}=${id}`,
    );
    return pods.length;
  }

  private into(
    w: DataWork,
    app: ApplicationEntity,
    family: DumpFamily,
    label: string,
  ): CopyInto {
    const into = signInTo(app, this.secrets.valuesOf(app), w.namespace, family);
    if (into) return into;
    throw new CannotGoOnError(
      'Flui does not know how to sign in to the database of the copy.',
      label,
    );
  }

  /** Of the application its database came with, when it makes one of its own at first start. */
  private ownDatabase(
    w: DataWork,
    database: SnapshotComponent,
  ): OwnDatabase | undefined {
    const { snapshot } = w.work;
    for (const component of snapshot.components) {
      if (!database.install || component.install !== database.install) continue;
      const own = factsOf(component, snapshot)?.ownDatabase;
      const password =
        own &&
        this.secrets.valuesOf(rowOf(component, w.work)).get(own.passwordIn);
      if (password) return { database: own.name, role: own.role, password };
    }
    return undefined;
  }
}
