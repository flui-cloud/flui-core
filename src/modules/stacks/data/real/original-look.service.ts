import { Injectable, Logger } from '@nestjs/common';
import type { ApplicationEntity } from '../../../applications/entities/application.entity';
import {
  DumpTarget,
  SignInUnknown,
  dumpTargetOf,
} from '../../../backups/services/dump-target.util';
import type {
  DumpFamily,
  DumpFamilySpec,
} from '../../../backups/services/logical-dump.util';
import { KubePortForwardService } from '../../../database-console/services/kube-port-forward.service';
import { KubernetesService } from '../../../infrastructure/shared/services/kubernetes.service';
import { withTimeout } from '../../../infrastructure/shared/utils/with-timeout.util';
import { databaseHaServes } from '../../../postgres-ha/postgres-ha.types';
import { haCandidatesFrom } from '../../../postgres-ha/utils/postgres-ha-feasibility.core';
import { portsOf } from '../../core/stack-snapshot.core';
import { CannotGoOnError } from '../../executor/executor-errors';
import { STEP_MINUTES } from '../step-job.core';
import { engineOf, familyOf } from '../step-scripts.core';
import { OriginalSecretsService } from './original-secrets.service';
import {
  CopyFacts,
  factsIn,
  ReadFrom,
  lookScript,
  whyRefused,
} from './copy-scripts.core';
import {
  CopyRefused,
  EngineCopy,
  EngineFacts,
  EngineSource,
} from './engines/engine-copy';
import { engineCopyOf } from './engines/engines.core';
import { declaredDatabase } from './sign-in.core';
import { noteOf } from '../../core/copy-notes.core';

const MOVING =
  'It is being moved to high availability, so either side of the move may have the last of its data. Ask again once the move has ended.';

const OF_SEVERAL_SERVERS = [
  noteOf(
    'original_slowed',
    `it is highly available, and is read from the server that takes the writes, in at most ${STEP_MINUTES} minutes. No write waits for the copy, but until it ends that server keeps every row that is changed or removed meanwhile, so it takes more room.`,
  ),
  noteOf(
    'copy_may_stop',
    'when another server takes over meanwhile, the copy stops, nothing of it is kept, and it has to be asked for again.',
  ),
];

export const readFrom = ({
  databaseHa,
}: ApplicationEntity): ReadFrom | undefined => {
  if (!databaseHa) return undefined;
  return databaseHaServes(databaseHa) ? 'primary' : 'single';
};

/** The plan and every other copy wait for it. */
const LOOK_MS = 60_000;

type Answering = Pick<DumpFamilySpec, 'defaultPort'> &
  Pick<EngineCopy, 'onlyThere'>;

export const portFor = (
  { port }: ApplicationEntity,
  { onlyThere, defaultPort }: Answering,
): number => (!onlyThere && port) || defaultPort;

/** What a running original says of itself before anything of it is copied. */
@Injectable()
export class OriginalLookService {
  private readonly logger = new Logger(OriginalLookService.name);

  constructor(
    private readonly k8s: KubernetesService,
    private readonly tunnels: KubePortForwardService,
    private readonly secrets: OriginalSecretsService,
  ) {}

  /** What there is to copy, from the running database. It reads nothing of what people wrote. */
  async look(
    kubeconfig: string,
    app: ApplicationEntity,
    label: string,
    stack: EngineSource['stack'],
  ): Promise<
    CopyFacts & Partial<Pick<EngineFacts, 'noted' | 'takes' | 'again'>>
  > {
    const engine = engineCopyOf(app);
    if (engine) return this.lookInto(kubeconfig, app, engine, label, stack);
    const from = readFrom(app);
    const said = await this.inTime(label, async () => {
      const { family, target } = await this.sourceOf(kubeconfig, app, label);
      const script = Buffer.from(
        lookScript(family, from, declaredDatabase(this.secrets.valuesOf(app))),
      ).toString('base64');
      return this.k8s.execInPod(
        kubeconfig,
        target.namespace,
        target.labelSelector,
        target.container,
        ['sh', '-c', `bash -c "$(echo ${script} | base64 -d)" 2>&1; exit 0`],
      );
    });
    const refused = whyRefused(said);
    if (refused) throw new CannotGoOnError(refused, label);
    const facts = factsIn(said);
    if (facts)
      return from === 'primary'
        ? { ...facts, noted: OF_SEVERAL_SERVERS }
        : facts;
    this.logger.warn(`${app.slug} could not be looked at: ${said.slice(-500)}`);
    throw new CannotGoOnError(
      'Its database did not say what it holds, so it cannot be copied now.',
      label,
    );
  }

  /** `copyOn` is the server of the copy, once it has one. */
  async lookInto(
    kubeconfig: string,
    app: ApplicationEntity,
    engine: EngineCopy,
    label: string,
    stack: EngineSource['stack'],
    copyOn?: string,
  ): Promise<EngineFacts> {
    const target = await this.running(kubeconfig, app, engine, label);
    try {
      return await this.inTime(label, async () => {
        const nodes = haCandidatesFrom(await this.k8s.listNodes(kubeconfig));
        const alone = !nodes.some(
          (n) => n.schedulable && n.name !== target.node,
        );
        return engine.look(
          {
            env: await this.secrets.signInOf(kubeconfig, app, engine),
            port: target.port,
            folders: (app.volumes ?? []).flatMap((v) => v.mountPath || []),
            stack,
            through: async (port, work) => {
              const tunnel = await this.tunnels.open(
                kubeconfig,
                target.namespace,
                target.labelSelector,
                port,
              );
              try {
                return await work(tunnel.localPort);
              } finally {
                await tunnel.dispose();
              }
            },
            ask: (command) =>
              this.k8s.execInPod(
                kubeconfig,
                target.namespace,
                target.labelSelector,
                target.container,
                command,
              ),
          },
          { job: alone, copy: copyOn ? copyOn === target.node : alone },
        );
      });
    } catch (error) {
      if (error instanceof CopyRefused) {
        throw new CannotGoOnError(error.message, label);
      }
      if (error instanceof CannotGoOnError) throw error;
      this.logger.warn(`${app.slug} could not be looked at: ${error.message}`);
      throw new CannotGoOnError(
        'It did not say what it holds, so it cannot be copied now.',
        label,
      );
    }
  }

  private async inTime<T>(label: string, ask: () => Promise<T>): Promise<T> {
    const answer = await withTimeout(
      ask().then(
        (said) => ({ said }),
        (error: Error) => ({ error }),
      ),
      LOOK_MS,
    );
    if (!answer) {
      throw new CannotGoOnError(
        `It did not say what it holds within ${LOOK_MS / 1000} seconds, so it cannot be copied now. Ask again.`,
        label,
      );
    }
    if ('error' in answer) throw answer.error;
    return answer.said;
  }

  async sourceOf(
    kubeconfig: string,
    app: ApplicationEntity,
    label: string,
  ): Promise<{
    family: DumpFamily | null;
    target: DumpTarget;
  }> {
    const family = familyOf(engineOf(app));
    return {
      family,
      target: await this.running(kubeconfig, app, family, label),
    };
  }

  async running(
    kubeconfig: string,
    app: ApplicationEntity,
    by: Answering | null,
    label: string,
  ): Promise<DumpTarget> {
    if (app.databaseHa?.state === 'copying') {
      throw new CannotGoOnError(MOVING, label);
    }
    const served = portsOf(app);
    if (by?.onlyThere && served.length && !served.includes(by.defaultPort)) {
      throw new CannotGoOnError(
        `It was installed without port ${by.defaultPort}, which Flui copies its data through.`,
        label,
      );
    }
    const target =
      by &&
      (await dumpTargetOf(this.k8s, kubeconfig, app, by).catch((error) => {
        if (!(error instanceof SignInUnknown)) throw error;
        throw new CannotGoOnError(error.message, label);
      }));
    if (target) {
      return by.onlyThere ? { ...target, port: by.defaultPort } : target;
    }
    throw new CannotGoOnError(
      'The original of this database is not running, so its data cannot be copied. Start it, then ask again.',
      label,
    );
  }
}
