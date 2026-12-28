/* eslint-disable sonarjs/regex-complexity --
   A form that is recognised is one expression, so what it lets through can be
   read in one place; the specs try each of them. */
import { randomBytes } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import type { ApplicationEntity } from '../../../applications/entities/application.entity';
import type { ApplicationEnvVar } from '../../../applications/interfaces/source-config.interface';
import {
  DumpTarget,
  SignInUnknown,
  dumpTargetOf,
} from '../../../backups/services/dump-target.util';
import type {
  DumpFamily,
  DumpFamilySpec,
} from '../../../backups/services/logical-dump.util';
import { ENGINE_PROFILES } from '../../../database-console/engine/engine-profile';
import { withAdvisoryLock } from '../../../common/leadership/advisory-lock';
import { KubePortForwardService } from '../../../database-console/services/kube-port-forward.service';
import { DATA_JOB_LABEL } from '../../../infrastructure/egress/egress-policy.core';
import { KubernetesService } from '../../../infrastructure/shared/services/kubernetes.service';
import { withTimeout } from '../../../infrastructure/shared/utils/with-timeout.util';
import { claimNameForVolume } from '../../../applications/services/application-manifest-generator.service';
import { databaseHaServes } from '../../../postgres-ha/postgres-ha.types';
import { haCandidatesFrom } from '../../../postgres-ha/utils/postgres-ha-feasibility.core';
import { EncryptionService } from '../../../shared/encryption/services/encryption.service';
import { factsOf } from '../../core/data-keys.core';
import { buildCopyWayIn } from '../../core/instance-space.manifest';
import {
  type SnapshotComponent,
  portsOf,
} from '../../core/stack-snapshot.core';
import { rowOf } from '../../executor/copy-components.service';
import { CannotGoOnError } from '../../executor/executor-errors';
import type { DataWork } from '../data-work';
import type { DataRun, InstanceData } from '../instance-data.core';
import {
  STEP_MINUTES,
  StepJob,
  jobName,
  secretForms,
  tellable,
} from '../step-job.core';
import { engineOf, familyOf } from '../step-scripts.core';
import {
  CopyFacts,
  CopyInto,
  CopyJob,
  OwnDatabase,
  copyEnv,
  copyFiles,
  factsIn,
  ReadFrom,
  lookScript,
  whyNotCopied,
  whyRefused,
} from './copy-scripts.core';
import {
  CopyRefused,
  DISK,
  EngineCopy,
  EngineFacts,
  EngineSource,
  diskOfCopyFull,
  saidIn,
} from './engines/engine-copy';
import { removeCopy } from './copy-traces';
import { copiesVolumes, engineCopyOf } from './engines/engines.core';
import {
  LIST_KEYS,
  MEILISEARCH_COPY,
  keysInCopy,
} from './engines/meilisearch.core';
import { VOLUMES_PORT, leadsBack } from './engines/volume.core';
import {
  Receiving,
  receiverName,
  receiverOf,
  receiverService,
  volumeJobs,
} from './engines/volume-jobs.core';
import { OriginalStopService } from './original-stop.service';
import { declaredDatabase, rootIn, signInTo, valuesOf } from './sign-in.core';
import { mostThatFits, sizeLabel, volumeBytesOf } from './real-data.core';

/** A job in the space of the original goes by itself, whatever became of who started it. */
const GOES_AFTER_SECONDS = 24 * 3600;

const ITS_OWN_SERVER = {
  name: 'FLUI_ON',
  valueFrom: { fieldRef: { fieldPath: 'spec.nodeName' } },
};

const MOVING =
  'It is being moved to high availability, so either side of the move may have the last of its data. Ask again once the move has ended.';
const OF_SEVERAL_SERVERS = [
  `it is highly available, and is read from the server that takes the writes, in at most ${STEP_MINUTES} minutes. No write waits for the copy, but until it ends that server keeps every row that is changed or removed meanwhile, so it takes more room.`,
  'when another server takes over meanwhile, the copy stops, nothing of it is kept, and it has to be asked for again.',
];

const readFrom = ({ databaseHa }: ApplicationEntity): ReadFrom | undefined => {
  if (!databaseHa) return undefined;
  return databaseHaServes(databaseHa) ? 'primary' : 'single';
};

/** The plan and every other copy wait for it. */
const LOOK_MS = 60_000;

/** What is shorter than this is found in anything. */
const TELLING = 8;

/** What Flui puts after the name of an application to reach it, its pooler or its standbys. */
const HOSTS = ['svc', 'headless', 'pooler', 'ha'];

/** What an engine is signed in to with, whether somebody marked it as secret or not. */
const SIGN_IN = new Set([
  ...Object.values(ENGINE_PROFILES).flatMap((p) => p.secretPasswordKeys),
  'CLICKHOUSE_PASSWORD',
  'GARAGE_DEFAULT_SECRET_KEY',
  'MARIADB_ROOT_PASSWORD',
  'MEILI_MASTER_KEY',
  'MYSQL_ROOT_PASSWORD',
  'OPENBAO_TOKEN',
  'OPENSEARCH_INITIAL_ADMIN_PASSWORD',
  'POSTGRESQL_PASSWORD',
  'RABBITMQ_DEFAULT_PASS',
  'REDISCLI_AUTH',
]);
/** As it is written, and as whoever connects reads it. */
const readings = (password: string): string[] => {
  try {
    return [password, decodeURIComponent(password)];
  } catch {
    return [password];
  }
};
/** `password=…`, `"password": "…"` and the same of the keys that some services call by another name. */
const NAMED_PASSWORD =
  /(?:password|passwd|pwd|client_?secret|SharedAccessKey|AccountKey|["']pass(?=["']))["']?\s*[=:]\s*(?:"((?:[^"\\]|""|\\.)+)"|'((?:[^'\\]|''|\\.)+)'|([^\s;&,"'}]+))/gi;
const SAYS_NONE =
  /^(null|none|undefined|true|false|yes|no|on|off|\d{1,3}|\$\{\w*)$/i;
/** `scheme://user:password@`, whatever is in the password, `user:password@` and `user/password@`. */
const ADDRESS =
  /^(?:(?:[a-z][\w+.:-]*:\/\/)[^:@/\s]*:|(?:jdbc:oracle:thin:)?[^:@/\s]+[:/](?!\/))(\S+)@[^@]*$/i;
/** Those that can be nothing else: the address of several servers is no URL, and neither is the one Go reads. */
const SURE_ADDRESS =
  /^(?:[a-z][\w+.-]*:\/\/[^:@/\s]*:([^@/\s]+)@[^@]*|[^:@/\s]+:(\S+)@(?:tcp|unix)\(.*)$/i;
const NEXT_ADDRESS = /(?<![\s,;])[\s,;]+(?=[a-z][\w+.-]*:\/\/)/i;
/** One that stands in something longer, as the settings of an application kept whole. */
const ADDRESS_WITHIN =
  /(?<![\w+.-])[a-z][\w+.-]*:\/\/[^:@/\s"']*:([^@/\s"']+)@/gi;
const IS_ADDRESS = /^[a-z][\w+.-]*:\/\//i;
const LONGEST_ADDRESS = 16_384;
/** Up to each `@` there is, since the password and what follows it may have one too. */
const upToEach = (found: string): string[] =>
  found
    .split('@', 5)
    .map((_, i, parts) => parts.slice(0, i + 1).join('@'))
    .concat(found);
/** As JSON writes a letter it may also write as itself. */
const asJson = (written: string): string[] => {
  try {
    return [JSON.parse(`"${written}"`) as string];
  } catch {
    return [];
  }
};
const namedIn = (value: string): string[] =>
  [...value.matchAll(NAMED_PASSWORD)].flatMap(([, double, single, bare]) => {
    const named = double ?? single ?? bare;
    if (bare && SAYS_NONE.test(bare)) return [];
    return [
      ...readings(named),
      named.replace(/(["'])\1|\\(.)/g, '$1$2'),
      ...(double ? asJson(double) : []),
    ];
  });
const inAddress = (value: string): string[] => {
  const within = IS_ADDRESS.test(value)
    ? []
    : [...value.matchAll(ADDRESS_WITHIN)].flatMap(([, one]) => readings(one));
  let isUrl = false;
  try {
    const { password, protocol } = new URL(value);
    if (password) return [...within, ...readings(password)];
    if (/^(https?|mailto):$/.test(protocol)) return within;
    // Go writes `user:password@tcp(…)`, which is one with nothing in it.
    isUrl = /^[^:]+:\/\//.test(value);
  } catch {
    // Not every way to write an address is a URL.
  }
  const sure = isUrl ? null : SURE_ADDRESS.exec(value);
  const found = ADDRESS.exec(value);
  // A password of any letters may look like an address: a short piece of it says nothing.
  const pieces = found ? upToEach(found[1]).flatMap(readings) : [];
  return [
    ...within,
    ...(sure ? readings(sure[1] ?? sure[2]) : []),
    ...pieces.filter((piece) => piece.length >= TELLING),
  ];
};
/** An address with a password in it is found by the password too. */
const passwordsIn = (value: string): string[] => {
  if (value.length > LONGEST_ADDRESS) return [value];
  const addresses = value.split(NEXT_ADDRESS).flatMap(inAddress);
  return [...new Set([value, ...namedIn(value), ...addresses])];
};
const shortIn = (value: string): boolean =>
  passwordsIn(value).some((p) => p && p.length < TELLING);
const needlesIn = (value: string): string[] =>
  secretForms(
    passwordsIn(value).flatMap((p) => [p, JSON.stringify(p).slice(1, -1)]),
  ).filter((form) => form.length >= TELLING && !form.startsWith('-----'));
const isPassword = (v: ApplicationEnvVar): boolean =>
  !!v.secret || !!v.externalSecretRef || SIGN_IN.has(v.name);
/** Often marked as secret with the rest, and no secret by itself. */
const NAMES_A_PLACE =
  /(^|_|^PG)(USER|USERNAME|DB|DATABASE|DB_?NAME|DATABASE_NAME|HOST|HOSTNAME|PORT)$/i;
const NAMES_A_SECRET =
  /PASSWORD|PASSWD|SECRET|TOKEN|APIKEY|(^|_)(PASS|PWD|KEYS?)(_|$)/i;
/** A name, a server with its port, an address of the network, one of mail. */
const IS_A_PLACE =
  /^([\w.-]+(:\d{1,5})?|\[?[\da-f:.]*:[\da-f:.]*\]?|[\w.+-]+@[\w.-]+)$/i;
const isNoSecret = (name: string, value: string | null): boolean =>
  value !== null &&
  value.length < 256 &&
  NAMES_A_PLACE.test(name) &&
  !NAMES_A_SECRET.test(name) &&
  IS_A_PLACE.test(value);
/** What anybody may have written for another reason. */
const isWord = (value: string): boolean => /^[a-z]{8,16}$/i.test(value);

/** What the copy of an application's volumes needs besides the application. */
export interface VolumesOf {
  /** Every application of the original. */
  parts: ApplicationEntity[];
  receiving: () => Promise<Receiving>;
}

const labelIn = ({ work }: DataWork, { id, name }: ApplicationEntity): string =>
  work.snapshot.components.find((c) => c.applicationId === id)?.label ?? name;

/** A permanent copy is let out once it is ready, so nothing may be in it that nobody could look for. */
export const notSearched = (hidden: string[]): string =>
  `Its files are searched for the passwords of the original before a permanent copy keeps them, and Flui cannot look for all of them: ${hidden.join('; ')}. Give those a longer value that Flui keeps, take the mark of a secret off those that are none, start the files empty, or copy them into a temporary instance, which reaches nothing of the original.`;

type Answering = Pick<DumpFamilySpec, 'defaultPort'> &
  Pick<EngineCopy, 'onlyThere'>;

const portFor = (
  { port }: ApplicationEntity,
  { onlyThere, defaultPort }: Answering,
): number => (!onlyThere && port) || defaultPort;

/** A number is no reason to whoever reads it. */
const inWords = (ended: string): string => {
  const code = /^It ended with code (\S+)\.$/.exec(ended)?.[1];
  if (!code) return ended;
  return code === '137'
    ? 'Copying it used all the memory it may have and was stopped.'
    : `The copy stopped for a reason Flui does not recognise (code ${code}). Ask again. If it ends the same way, leave this data out.`;
};

/** A server that goes without closing its connections leaves a dump waiting for it. Two hours, unless asked sooner. */
const NOTICES_WHO_IS_GONE = {
  sysctls: [
    { name: 'net.ipv4.tcp_keepalive_time', value: '20' },
    { name: 'net.ipv4.tcp_keepalive_intvl', value: '5' },
    { name: 'net.ipv4.tcp_keepalive_probes', value: '4' },
  ],
};

/**
 * Brings the data of a database into the one of an instance, in one go. The
 * job runs next to the original, where its password is already, so that
 * neither the password nor a way to the original ever enters the instance.
 */
@Injectable()
export class RealCopyService {
  private readonly logger = new Logger(RealCopyService.name);

  constructor(
    private readonly k8s: KubernetesService,
    private readonly encryption: EncryptionService,
    @InjectDataSource() private readonly db: DataSource,
    private readonly tunnels: KubePortForwardService,
    private readonly stops: OriginalStopService,
  ) {}

  /** What there is to copy, from the running database. It reads nothing of what people wrote. */
  async look(
    kubeconfig: string,
    app: ApplicationEntity,
    label: string,
    stack: EngineSource['stack'],
  ): Promise<
    CopyFacts & Partial<Pick<EngineFacts, 'notes' | 'takes' | 'again'>>
  > {
    const engine = engineCopyOf(app);
    if (engine) return this.lookInto(kubeconfig, app, engine, label, stack);
    const from = readFrom(app);
    const said = await this.inTime(label, async () => {
      const { family, target } = await this.sourceOf(kubeconfig, app, label);
      const script = Buffer.from(
        lookScript(family, from, declaredDatabase(this.valuesOf(app))),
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
        ? { ...facts, notes: OF_SEVERAL_SERVERS }
        : facts;
    this.logger.warn(`${app.slug} could not be looked at: ${said.slice(-500)}`);
    throw new CannotGoOnError(
      'Its database did not say what it holds, so it cannot be copied now.',
      label,
    );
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
      return this.volumeJob(w, run, component, source, engine, volumes);
    }
    if (engine) return this.engineJob(w, run, component, source, engine);
    const { family, target } = await this.sourceOf(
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
    return rootIn(this.valuesOf(app));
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
      this.valuesOf(app).get('MEILI_MASTER_KEY');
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

  private async volumeJob(
    w: DataWork,
    run: DataRun,
    component: SnapshotComponent,
    source: ApplicationEntity,
    engine: EngineCopy,
    { parts, receiving }: VolumesOf,
  ): Promise<StepJob> {
    const { label } = component;
    const { kubeconfig, namespace } = w;
    if (w.held.kind === 'clone') {
      const { hidden } = await this.searchedFor(
        kubeconfig,
        source,
        parts,
        (p) => labelIn(w, p),
      );
      if (hidden.length) throw new CannotGoOnError(notSearched(hidden), label);
    }
    const target = await this.running(kubeconfig, source, engine, label);
    if (!target.node) {
      throw new CannotGoOnError(
        'Flui cannot tell which server the original runs on, and its volume can only be read there. Ask again once it runs.',
        label,
      );
    }
    const claims: string[] = [];
    for (const { name } of rowOf(component, w.work).volumes ?? []) {
      const volume = source.volumes?.find((v) => v.name === name);
      const claim = volume && claimNameForVolume(source, volume);
      const there =
        claim &&
        (await this.k8s.getResource(
          kubeconfig,
          'PersistentVolumeClaim',
          claim,
          source.k8sNamespace,
        ));
      const modes: string[] = there?.spec?.accessModes ?? [];
      if (!there || modes.includes('ReadWriteOncePod')) {
        throw new CannotGoOnError(
          there
            ? `Its volume "${name}" can be used by one program at a time, so it cannot be read while the original runs.`
            : `The original has no volume "${name}" any more, so its data cannot be copied.`,
          label,
        );
      }
      claims.push(claim);
    }
    const facts = await this.lookInto(
      kubeconfig,
      source,
      engine,
      label,
      w.work.snapshot,
    );
    const { snapshot } = w.work;
    const { connection } = factsOf(component, snapshot) ?? {};
    const to = await receiving();
    // The one that waits may be there already, and it only knows the word it was given.
    const waiting = await this.k8s.getResource(
      kubeconfig,
      'Secret',
      jobName({ kind: run.kind, id: receiverOf(run) }),
      namespace,
    );
    const known = waiting?.data?.token;
    return volumeJobs({
      run,
      token: known
        ? Buffer.from(known, 'base64').toString()
        : randomBytes(24).toString('hex'),
      from: { target, claims },
      to: {
        ...to,
        namespace,
        ...(w.held.kind === 'clone' ? { clone: w.held.id } : {}),
      },
      facts,
      needles: {
        addresses: parts.flatMap(({ slug }) =>
          HOSTS.map((end) => `${slug}-${end}`),
        ),
        passwords: (await this.passwordsOf(kubeconfig, source, parts)).flatMap(
          (p) => (p.isLeft ? [] : needlesIn(p.value ?? '')),
        ),
        settled:
          connection && w.held.kind === 'instance' ? [connection.file] : [],
      },
      goesAfterSeconds: GOES_AFTER_SECONDS,
      twice: !!w.instance.realData.stopOriginal,
    });
  }

  /**
   * The secrets of the other parts of the original its files cannot be
   * searched for, each with why, those that may be found there without being
   * the secret, and those taken for none. Never a word of what they are.
   */
  async searchedFor(
    kubeconfig: string,
    source: ApplicationEntity,
    parts: ApplicationEntity[],
    labelOf: (app: ApplicationEntity) => string,
  ): Promise<Record<'hidden' | 'words' | 'left', string[]>> {
    const hidden: string[] = [];
    const words: string[] = [];
    const left: string[] = [];
    const all = await this.passwordsOf(kubeconfig, source, parts);
    for (const { of, name, value, isLeft } of all) {
      const which = `${name} of "${labelOf(of)}"`;
      if (isLeft) left.push(which);
      else if (value === null)
        hidden.push(`${which} has no value Flui can read`);
      else if (shortIn(value)) {
        hidden.push(
          `${which} has fewer than ${TELLING} characters, which are found in anything`,
        );
      } else if (isWord(value)) words.push(which);
    }
    return { hidden, words, left };
  }

  /** What opens the other parts of the original, wherever it is kept. */
  private async passwordsOf(
    kubeconfig: string,
    source: ApplicationEntity,
    parts: ApplicationEntity[],
  ): Promise<
    Array<{
      of: ApplicationEntity;
      name: string;
      value: string | null;
      isLeft?: boolean;
    }>
  > {
    const found = [];
    for (const of of parts) {
      if (of.id === source.id) continue;
      const values = this.valuesOf(of);
      for (const v of (of.env ?? []).filter(isPassword)) {
        const { name, externalSecretRef: at, pending } = v;
        let value: string | null = values.get(name) ?? '';
        if (at) {
          value = await this.keptIn(kubeconfig, of, at.secretName, at.key);
        } else if (pending) value = null;
        const isLeft = !SIGN_IN.has(name) && isNoSecret(name, value);
        found.push({ of, name, value, isLeft });
      }
      const name = engineCopyOf(of)?.keptAs;
      if (!name) continue;
      const value = await this.keptIn(
        kubeconfig,
        of,
        `${of.slug}-secret`,
        name,
      );
      found.push({ of, name, value });
    }
    return found;
  }

  private async keptIn(
    kubeconfig: string,
    { k8sNamespace }: ApplicationEntity,
    secret: string,
    key: string,
  ): Promise<string | null> {
    const kept = (
      await this.k8s.getResource(kubeconfig, 'Secret', secret, k8sNamespace)
    )?.data?.[key];
    return kept ? Buffer.from(kept, 'base64').toString() : null;
  }

  /** `copyOn` is the server of the copy, once it has one. */
  private async lookInto(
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
            env: await this.signInOf(kubeconfig, app, engine),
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

  private async engineJob(
    w: DataWork,
    run: DataRun,
    component: SnapshotComponent,
    source: ApplicationEntity,
    engine: EngineCopy,
  ): Promise<StepJob> {
    const { label } = component;
    const app = rowOf(component, w.work);
    const target = await this.running(w.kubeconfig, source, engine, label);
    const copy = await dumpTargetOf(this.k8s, w.kubeconfig, app, engine);
    const facts = await this.lookInto(
      w.kubeconfig,
      source,
      engine,
      label,
      w.work.snapshot,
      copy?.node,
    );
    const signIn = engine.signIn(
      await this.signInOf(w.kubeconfig, app, engine),
      await this.signInOf(w.kubeconfig, source, engine),
    );
    if (!signIn) {
      throw new CannotGoOnError(
        'Flui does not know how to sign in to the one of the copy.',
        label,
      );
    }
    if (facts.fills && copy) {
      await this.assertDisk(copy, app, facts.fills, label);
    }
    const { memory, disk } = facts;
    const asked = (what: 'requests' | 'limits') => ({
      memory: String(memory[what]),
      'ephemeral-storage': String(disk[what]),
    });
    return {
      run,
      namespace: target.namespace,
      files: { ...engine.files, ...signIn },
      env: {
        FLUI_DB_HOST: target.host,
        FLUI_DB_PORT: String(target.port),
        FLUI_TO_HOST: `${app.slug}-svc.${w.namespace}.svc.cluster.local`,
        FLUI_TO_PORT: String(portFor(app, engine)),
        FLUI_MOST_BYTES: String(mostThatFits(volumeBytesOf(app.volumes))),
        FLUI_COPY_ID: run.id,
        FLUI_DISK_BYTES: String(disk.limits),
        FLUI_FROM_ON: target.node ?? '',
        FLUI_TO_ON: copy?.node ?? '',
        ...facts.tells,
      },
      pod: {
        containers: [
          {
            name: target.container,
            env: [...(target.env as Array<{ name: string }>), ITS_OWN_SERVER],
            envFrom: target.envFrom,
            resources: {
              requests: { cpu: '50m', ...asked('requests') },
              limits: { cpu: '500m', ...asked('limits') },
            },
          },
        ],
        imagePullSecrets: target.imagePullSecrets,
        tolerations: target.tolerations,
        automountServiceAccountToken: false,
        enableServiceLinks: false,
        securityContext: NOTICES_WHO_IS_GONE,
      },
      container: target.container,
      image: engine.image ?? target.image,
      notOn: target.node,
      goesAfterSeconds: GOES_AFTER_SECONDS,
    };
  }

  /** The size of a volume is no limit where it is a folder of its server, which everything there shares. */
  private async assertDisk(
    copy: DumpTarget,
    { volumes }: ApplicationEntity,
    needed: number,
    label: string,
  ): Promise<void> {
    const at = (volumes ?? []).find((v) => v.mountPath)?.mountPath;
    if (!at) return;
    const said = await this.k8s.execInPod(
      copy.kubeconfig,
      copy.namespace,
      copy.labelSelector,
      copy.container,
      ['sh', '-c', `${DISK}; disk "$1"`, 'sh', at],
    );
    const free = Number.parseInt(said, 10);
    if (Number.isNaN(free)) {
      throw new CannotGoOnError(
        'The server the copy runs on did not say how much room it has on its disk, so nothing was copied. Ask again.',
        label,
      );
    }
    if (free >= needed) return;
    throw new CannotGoOnError(
      diskOfCopyFull(sizeLabel(needed), sizeLabel(Math.max(free, 0))),
      label,
    );
  }

  private async sourceOf(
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

  private async running(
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

  private into(
    w: DataWork,
    app: ApplicationEntity,
    family: DumpFamily,
    label: string,
  ): CopyInto {
    const into = signInTo(app, this.valuesOf(app), w.namespace, family);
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
        own && this.valuesOf(rowOf(component, w.work)).get(own.passwordIn);
      if (password) return { database: own.name, role: own.role, password };
    }
    return undefined;
  }

  /** Its variables, and what Flui keeps beside them to get in. */
  private async signInOf(
    kubeconfig: string,
    app: ApplicationEntity,
    { keptAs }: EngineCopy,
  ): Promise<Map<string, string>> {
    const values = this.valuesOf(app);
    if (!keptAs) return values;
    const kept = await this.keptIn(
      kubeconfig,
      app,
      `${app.slug}-secret`,
      keptAs,
    );
    return kept ? values.set(keptAs, kept) : values;
  }

  valuesOf(app: ApplicationEntity): Map<string, string> {
    return valuesOf(app, (sealed) => this.encryption.decrypt(sealed));
  }
}
