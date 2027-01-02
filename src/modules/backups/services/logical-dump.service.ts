import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { StorageBackendFactory } from '../../storage/factories/storage-backend.factory';
import { BackupDestinationEntity } from '../entities/backup-destination.entity';
import { BackupPolicyRepository } from '../repositories/backup-policy.repository';
import { BackupDestinationRepository } from '../repositories/backup-destination.repository';
import { BackupDestinationsService } from './backup-destinations.service';
import { RestoreStrategy } from '../enums/restore-job.enum';
import { DestinationRole } from '../enums/destination-role.enum';
import { RCLONE_IMAGE } from '../backups.constants';
import {
  ArtifactEngineFacts,
  ContinuousBackupEngine,
  DumpSource,
  LoadNotSeenError,
  LoadedDump,
} from './continuous-backup-engine.interface';
import { MOST } from '../../stacks/data/real/engines/ferretdb-documents.core';
import {
  DUMP_OF,
  DumpFamily,
  dumpDatabaseKey,
  dumpLabel,
  dumpLabelToIso,
  dumpObjectKey,
  dumpPrefix,
  renderDumpJob,
  answersScript,
  holdsScript,
  dumpScript,
  FERRETDB,
  familyOf,
  toolingProbe,
} from './logical-dump.util';
import {
  imageNotArriving,
  willNotArrive,
} from '../../infrastructure/shared/utils/image-download.util';
import { DUMP_REF, renderLoadJob } from './logical-load.util';
import { DumpTarget, dumpTargetOf } from './dump-target.util';
import {
  DumpContents,
  dumpContentsFrom,
  notLoaded,
} from './logical-dump-postgres.util';
import {
  tellableLog,
  whyNotLoaded,
  notLoadedError,
  whyHalfStopped,
} from './logical-dump-load.util';
import {
  olderServerNote,
  uncheckedVersionNote,
} from '../utils/engine-version.util';
import { trimSlashes } from '../utils/destination-layout.util';
import { BackupArtifactEntity } from '../entities/backup-artifact.entity';
import { PlaintextRetirementService } from './plaintext-retirement.service';
import {
  CRYPT_SUFFIX,
  CryptPasswords,
  RCLONE_CRYPT_CIPHER,
  cryptEnv,
  deriveCryptPasswords,
  isCryptSummary,
  remoteName,
  restorePasswords,
} from '../utils/rclone-crypt.util';
import { assertArchiveMayEnter } from '../../stacks/stack-errors';
import { rcloneS3Provider } from '../../storage/utils/s3-dialect';

interface StoredDump {
  remote: string;
  databaseRemote?: string;
  crypt?: CryptPasswords;
}

const READY_TIMEOUT_MS = 15 * 60_000;
const JOB_TIMEOUT_SECONDS = {
  dump: 2 * 60 * 60,
  // MariaDB's is read whole once before it is loaded.
  load: 4 * 60 * 60,
};
const JOB_POLL_INTERVAL_MS = 5_000;

const tablesLoaded = (logs: string): number | null => {
  const tables = /^FLUI_LOAD_TABLES=(\d+)$/m.exec(logs)?.[1];
  return tables === undefined ? null : Number(tables);
};

/**
 * Scheduled logical dumps for a database whose image cannot back itself up
 * continuously — the databases inside catalog bundles, which run the vendor's
 * own image.
 *
 * The dump runs in a Job built from the database's own image, so the dump
 * tool always matches the server, and borrows rclone from an init container,
 * because vendor images have no way to reach object storage. Credentials are
 * the workload's own: the Job reads the same env the database container reads.
 * A dump restores the moment it was taken and nothing after it; it is a
 * backup, not a point-in-time recovery.
 */
@Injectable()
abstract class LogicalDumpEngine implements ContinuousBackupEngine {
  abstract readonly engine: string;
  abstract readonly catalogSlug: string;
  abstract readonly family: DumpFamily;
  readonly restoreEnvPrefix = 'FLUI_DUMP_';
  readonly selfPrunesRepository = false;
  readonly replaysToEndWithoutTarget = true;
  readonly pointInTime = false;
  abstract readonly restoreStrategy: RestoreStrategy;

  protected readonly logger = new Logger(this.constructor.name);
  private readonly sizes = new Map<string, number>();
  private readonly lastBackup = new Map<
    string,
    { encrypted: boolean; format?: string; contents?: DumpContents }
  >();

  constructor(
    protected readonly k8s: KubernetesService,
    protected readonly encryption: EncryptionService,
    @InjectRepository(ApplicationEntity)
    protected readonly appRepo: Repository<ApplicationEntity>,
    @InjectRepository(ClusterEntity)
    protected readonly clusterRepo: Repository<ClusterEntity>,
    protected readonly policyRepo: BackupPolicyRepository,
    protected readonly destRepo: BackupDestinationRepository,
    protected readonly destinations: BackupDestinationsService,
    protected readonly storage: StorageBackendFactory,
    protected readonly retirement: PlaintextRetirementService,
  ) {}

  async resolveTarget(appId: string): Promise<DumpTarget> {
    const app = await this.appRepo.findOne({ where: { id: appId } });
    if (!app) throw new NotFoundException(`Application ${appId} not found`);
    const cluster = await this.clusterRepo.findOne({
      where: { id: app.clusterId },
    });
    if (!cluster?.kubeconfigEncrypted) {
      throw new NotFoundException(`Cluster ${app.clusterId} missing`);
    }
    const kubeconfig = this.encryption.decrypt(cluster.kubeconfigEncrypted);
    const target = await dumpTargetOf(this.k8s, kubeconfig, app, this.family);
    if (!target) {
      throw new BadRequestException(
        'This database is not running, so it cannot be backed up. Start it and try again.',
      );
    }
    return target;
  }

  private async exec(target: DumpTarget, script: string): Promise<string> {
    const b64 = Buffer.from(script, 'utf-8').toString('base64');
    return this.k8s.execInPod(
      target.kubeconfig,
      target.namespace,
      target.labelSelector,
      target.container,
      ['sh', '-c', `echo ${b64} | base64 -d | sh`],
    );
  }

  async requireTooling(appId: string): Promise<void> {
    const target = await this.resolveTarget(appId);
    const family = familyOf(this.family, target.image);
    const out = await this.exec(target, toolingProbe(family));
    const missing = /MISSING:(\S+)/.exec(out);
    if (missing) {
      throw new BadRequestException(
        `This database cannot be dumped: its image has no ${missing[1]}. ` +
          'Back up its volume instead.',
      );
    }
  }

  async enable(
    appId: string,
    destination?: BackupDestinationEntity,
  ): Promise<void> {
    await this.requireTooling(appId);
    if (destination) await this.destinations.passphraseFor(destination);
  }

  /** An installed database may still wait for a server with room, or for its first start. */
  async awaitWritable(appId: string): Promise<void> {
    const deadline = Date.now() + READY_TIMEOUT_MS;
    for (;;) {
      const answers = await this.resolveTarget(appId)
        .then((target) => this.exec(target, answersScript(this.family)))
        .catch(() => '');
      if (answers.includes('FLUI_ANSWERS')) return;
      if (Date.now() > deadline) {
        throw new Error(
          'The new database did not start in time. A server may not have room for it',
        );
      }
      await new Promise((r) => setTimeout(r, JOB_POLL_INTERVAL_MS));
    }
  }

  async disable(): Promise<void> {
    return;
  }

  artifactObjectPrefix(appId: string): string {
    return dumpPrefix(appId);
  }

  /** Both spellings: a label is either encrypted or not, and a missing key deletes as a no-op. */
  artifactObjectKeys(appId: string, engineRef: string): string[] {
    return [
      dumpObjectKey(appId, engineRef, this.family),
      dumpDatabaseKey(appId, engineRef),
    ].flatMap((key) => [`${key}${CRYPT_SUFFIX}`, key]);
  }

  /** A new database that signs in with the names of the source, so that what it holds belongs to them. */
  identityEnv({
    user,
    database,
  }: {
    user: string;
    database: string;
  }): Record<string, string> {
    if (this.family.name === 'postgres') {
      return {
        ...(user ? { POSTGRES_USER: user } : {}),
        ...(database ? { POSTGRES_DB: database } : {}),
      };
    }
    return {
      // The image refuses to make a second root.
      ...(user && user !== 'root' ? { MARIADB_USER: user } : {}),
      ...(database ? { MARIADB_DATABASE: database } : {}),
    };
  }

  buildRestoreEnv(): Record<string, string> {
    return {};
  }

  private remoteFor(
    dest: BackupDestinationEntity,
    key: string,
    encrypted: boolean,
  ): string {
    const prefix = trimSlashes(dest.pathPrefix);
    return `${remoteName(encrypted)}:${dest.bucket}/${prefix ? prefix + '/' : ''}${key}`;
  }

  private async primaryDestinationFor(
    appId: string,
  ): Promise<BackupDestinationEntity> {
    const policy = await this.policyRepo.findDbPolicyForApp(appId);
    const primary = policy?.destinations?.find(
      (d) => d.role === DestinationRole.PRIMARY,
    );
    const dest = primary
      ? await this.destRepo.findById(primary.destinationId)
      : null;
    if (!dest) {
      throw new NotFoundException(
        `No backup destination is recorded for database ${appId}`,
      );
    }
    return dest;
  }

  async baseBackup(appId: string): Promise<string> {
    const target = await this.resolveTarget(appId);
    const dest = await this.primaryDestinationFor(appId);
    const label = dumpLabel(new Date());
    const key = dumpObjectKey(appId, label, this.family);
    const crypt = deriveCryptPasswords(
      await this.destinations.passphraseFor(dest),
    );
    const family = familyOf(this.family, target.image);
    const out = await this.runJob(target, dest, {
      kind: 'dump',
      script: dumpScript(family),
      remote: this.remoteFor(dest, key, true),
      databaseRemote: this.remoteFor(dest, dumpDatabaseKey(appId, label), true),
      crypt,
    });
    const contents = dumpContentsFrom(out);
    this.lastBackup.set(appId, {
      encrypted: true,
      format: family.format,
      contents,
    });
    if (contents?.tables === 0) {
      this.logger.warn(
        `[dump] ${this.engine} app=${appId}: the database ${contents.database} holds no tables`,
      );
    }
    if (contents?.leftOut) {
      this.logger.warn(
        `[dump] ${this.engine} app=${appId}: only ${contents.database} was dumped, not ${contents.leftOut.join(', ')}`,
      );
    }
    if (contents?.isWithoutUsers) {
      this.logger.warn(
        `[dump] ${this.engine} app=${appId}: its users could not be read, and are not in it`,
      );
    }
    if (contents?.isLarge) {
      this.logger.warn(
        `[dump] ${this.engine} app=${appId}: over the ${MOST} that Flui has seen come back`,
      );
    }
    const bytes = Number(/FLUI_DUMP_BYTES=(\d+)/.exec(out)?.[1]);
    if (Number.isFinite(bytes)) this.sizes.set(`${appId}/${label}`, bytes);
    const size = Number.isFinite(bytes) ? ` (${bytes} bytes)` : '';
    this.logger.log(`[dump] ${this.engine} app=${appId} → ${key}${size}`);
    return label;
  }

  /**
   * Load one dump into a freshly installed database of the same engine.
   *
   * The new install boots empty. When it signs in with the names of the
   * source, the other roles of the dump come along with what they own;
   * otherwise everything belongs to the role it was created with. Any error
   * the loader reports fails the restore — a database that loaded half its
   * objects is not a restore.
   */
  async loadIntoRestored(
    newAppId: string,
    source: {
      sourceAppId: string;
      engineRef: string;
      engineVersion?: string;
      destination: BackupDestinationEntity;
      sameNames?: boolean;
      leaveSign?: boolean;
    },
    assertCurrent: () => Promise<void> = async () => undefined,
  ): Promise<LoadedDump> {
    const target = await this.resolveTarget(newAppId);
    await assertCurrent();
    await this.clearJobs(target, 'load');
    const versions = {
      engine: this.engine,
      backup: source.engineVersion,
      server: await this.readFrom(target, this.family.versionScript),
      loadedAsDump: true,
    };
    const note = uncheckedVersionNote(versions) ?? olderServerNote(versions);
    if (note) this.logger.warn(`[dump] app=${newAppId}: ${note}`);
    const { databaseRemote, ...stored } = await this.storedDump(source);
    await assertCurrent();
    const sameDatabase = source.sameNames || newAppId === source.sourceAppId;
    const out = await this.runJob(target, source.destination, {
      kind: 'load',
      dumpRef: source.engineRef,
      engineRef: source.leaveSign ? source.engineRef : undefined,
      ...stored,
      ...(databaseRemote && (sameDatabase || this.family.name !== 'postgres')
        ? { databaseRemote }
        : {}),
    });
    this.logger.log(
      `[dump] loaded ${source.engineRef}${stored.crypt ? ' (encrypted)' : ''} into app=${newAppId}`,
    );
    return { tables: tablesLoaded(out), left: notLoaded(out) };
  }

  async loadedAlready(
    newAppId: string,
    engineRef: string,
  ): Promise<LoadedDump | null> {
    const target = await this.resolveTarget(newAppId);
    const jobs = await this.k8s.listResourcesByLabel(
      target.kubeconfig,
      'Job',
      target.namespace,
      `${DUMP_OF}=${newAppId}`,
    );
    const done = (jobs ?? []).find(
      ({ metadata, status }) =>
        metadata?.name?.startsWith('flui-load-') &&
        metadata.labels?.[DUMP_REF] === engineRef &&
        status?.succeeded > 0,
    );
    if (!done) return null;
    const out = await this.jobLogs(target, done.metadata.name);
    return { tables: tablesLoaded(out), left: notLoaded(out) };
  }

  async holds(
    appId: string,
  ): Promise<{ tables: number; bytes: number } | null> {
    const said = await this.resolveTarget(appId)
      .then((target) => this.readFrom(target, holdsScript(this.family)))
      .catch(() => undefined);
    const [, tables, bytes] = /^(\d+)\s(\d+)$/.exec(said ?? '') ?? [];
    return tables ? { tables: Number(tables), bytes: Number(bytes) } : null;
  }

  async forgetLoad(newAppId: string): Promise<void> {
    await this.clearJobs(await this.resolveTarget(newAppId), 'load');
  }

  async dumpReader(source: DumpSource): Promise<Record<string, string>> {
    return this.readerEnv(source.destination, await this.storedDump(source));
  }

  async dumpWriter({
    sourceAppId,
    engineRef,
    destination,
  }: DumpSource): Promise<Record<string, string>> {
    return this.readerEnv(destination, {
      remote: this.remoteFor(
        destination,
        dumpObjectKey(sourceAppId, engineRef, this.family),
        true,
      ),
      databaseRemote: this.remoteFor(
        destination,
        dumpDatabaseKey(sourceAppId, engineRef),
        true,
      ),
      crypt: deriveCryptPasswords(
        await this.destinations.passphraseFor(destination),
      ),
    });
  }

  private async storedDump({
    sourceAppId,
    engineRef,
    destination,
  }: DumpSource): Promise<StoredDump> {
    const key = dumpObjectKey(sourceAppId, engineRef, this.family);
    const stored = await this.storedBeside(destination, key);
    const encrypted = this.isStoredEncrypted(stored, key);
    const databaseKey = dumpDatabaseKey(sourceAppId, engineRef);
    return {
      remote: this.remoteFor(destination, key, encrypted),
      ...(stored.some((k) => k.endsWith(`${databaseKey}${CRYPT_SUFFIX}`))
        ? { databaseRemote: this.remoteFor(destination, databaseKey, true) }
        : {}),
      ...(encrypted
        ? {
            crypt: restorePasswords(
              this.destinations.decryptPassphrase(destination),
              destination.name,
            ),
          }
        : {}),
    };
  }

  private readerEnv(
    dest: BackupDestinationEntity,
    { remote, databaseRemote, crypt }: StoredDump,
  ): Record<string, string> {
    return {
      RCLONE_CONFIG_FLUI_TYPE: 's3',
      RCLONE_CONFIG_FLUI_PROVIDER: rcloneS3Provider(dest.endpoint),
      RCLONE_CONFIG_FLUI_ACCESS_KEY_ID: this.encryption.decrypt(
        dest.accessKeyEncrypted,
      ),
      RCLONE_CONFIG_FLUI_SECRET_ACCESS_KEY: this.encryption.decrypt(
        dest.secretKeyEncrypted,
      ),
      RCLONE_CONFIG_FLUI_ENDPOINT: dest.endpoint,
      RCLONE_CONFIG_FLUI_REGION: dest.region || 'auto',
      RCLONE_CONFIG_FLUI_FORCE_PATH_STYLE: dest.forcePathStyle
        ? 'true'
        : 'false',
      FLUI_REMOTE: remote,
      ...(databaseRemote ? { FLUI_REMOTE_DATABASE: databaseRemote } : {}),
      ...(crypt ? cryptEnv(crypt) : {}),
    };
  }

  /**
   * Read from the bucket rather than the ledger: the object that is there is
   * the one that has to be read, and a dump whose plaintext was retired is
   * refused here instead of failing inside the job.
   */
  private isStoredEncrypted(stored: string[], key: string): boolean {
    if (stored.some((k) => k.endsWith(`${key}${CRYPT_SUFFIX}`))) return true;
    if (stored.some((k) => k.endsWith(key))) return false;
    throw new NotFoundException(
      `The dump ${key} is no longer in the destination bucket`,
    );
  }

  private async storedBeside(
    dest: BackupDestinationEntity,
    key: string,
  ): Promise<string[]> {
    const backend = this.storage.forProvider(dest.provider as any);
    const creds = this.destinations.toCredentials(dest);
    const folder = key.slice(0, key.lastIndexOf('/') + 1);
    return (await backend.listObjects(creds, folder)).keys;
  }

  async retirePlaintext(
    appId: string,
    latest: BackupArtifactEntity,
  ): Promise<void> {
    if (!isCryptSummary(latest.manifestSummary)) return;
    const dest = await this.primaryDestinationFor(appId);
    await this.retirement.afterEncryptedDatabaseBackup({
      appId,
      engine: this.engine,
      enginePrefix: dumpPrefix(appId),
      destinationId: dest.id,
      encryptedArtifactId: latest.id,
    });
  }

  private async runJob(
    target: DumpTarget,
    dest: BackupDestinationEntity,
    run: StoredDump & {
      engineRef?: string;
    } & ({ kind: 'dump'; script: string } | { kind: 'load'; dumpRef: string }),
  ): Promise<string> {
    assertArchiveMayEnter(target.namespace);
    const suffix = Date.now().toString(36);
    const jobName = `flui-${run.kind}-${target.appId.slice(0, 8)}-${suffix}`;
    const secretName = `${jobName}-s3`;
    const creds = {
      ...this.readerEnv(dest, run),
      ...(run.kind === 'dump'
        ? {
            FLUI_DB_HOST: target.host,
            FLUI_DB_PORT: String(target.port),
          }
        : {}),
    };
    const common = {
      jobName,
      namespace: target.namespace,
      appId: target.appId,
      image: target.image,
      rcloneImage: RCLONE_IMAGE,
      secretName,
      env: target.env,
      envFrom: target.envFrom,
      imagePullSecrets: target.imagePullSecrets,
      tolerations: target.tolerations,
      timeoutSeconds: JOB_TIMEOUT_SECONDS[run.kind],
    };
    const secret = (jobUid?: string) =>
      this.k8s.applyManifest(
        target.kubeconfig,
        JSON.stringify({
          apiVersion: 'v1',
          kind: 'Secret',
          metadata: {
            name: secretName,
            namespace: target.namespace,
            labels: { [DUMP_OF]: target.appId },
            // With its job, also when nobody is left to delete it.
            ...(jobUid
              ? {
                  ownerReferences: [
                    {
                      apiVersion: 'batch/v1',
                      kind: 'Job',
                      name: jobName,
                      uid: jobUid,
                    },
                  ],
                }
              : {}),
          },
          type: 'Opaque',
          stringData: creds,
        }),
      );
    await secret();
    let kept = false;
    try {
      await this.k8s.applyManifest(
        target.kubeconfig,
        JSON.stringify(
          run.kind === 'dump'
            ? renderDumpJob({ ...common, script: run.script })
            : renderLoadJob({
                ...common,
                engineRef: run.engineRef,
                dumpRef: run.dumpRef,
                family: familyOf(this.family, target.image),
                hasDescription: !!run.databaseRemote,
                host: target.host,
                port: target.port,
              }),
        ),
      );
      const job = await this.k8s
        .getResource(target.kubeconfig, 'Job', jobName, target.namespace)
        .catch(() => null);
      if (job?.metadata?.uid) {
        await secret(job.metadata.uid).catch((err: any) =>
          this.logger.warn(
            `[dump] ${jobName}: its keys are taken away by Flui alone: ${err?.message}`,
          ),
        );
      }
      const outcome = await this.waitForJob(target, jobName, run.kind);
      if (outcome === null && run.kind === 'load') {
        throw new LoadNotSeenError(
          'The cluster did not answer, so Flui could not see whether the backup was loaded',
        );
      }
      const logs = await this.jobLogs(target, jobName);
      if (!outcome) {
        const known =
          run.kind === 'load'
            ? whyNotLoaded(logs, await this.jobLogs(target, jobName, 'fetch'))
            : null;
        if (known) throw notLoadedError(known, logs);
        const tail = tellableLog(logs);
        const detail = tail ? ': ' + tail : '';
        throw new Error(
          `The database ${run.kind === 'dump' ? 'dump' : 'load'} failed${detail}`,
        );
      }
      // Left for a while: it is what says that the load ended, should Flui stop
      // before writing it down.
      kept = !!run.engineRef;
      return logs;
    } finally {
      if (!kept) {
        await this.k8s
          .deleteResource(target.kubeconfig, 'Job', jobName, target.namespace)
          .catch(() => undefined);
      }
      await this.k8s
        .deleteResource(
          target.kubeconfig,
          'Secret',
          secretName,
          target.namespace,
        )
        .catch(() => undefined);
    }
  }

  /** What a restore that was cut short left at work on this database, with the keys it was given. */
  private async clearJobs(target: DumpTarget, kind: 'load'): Promise<void> {
    const label = `${DUMP_OF}=${target.appId}`;
    const list = (type: string) =>
      this.k8s
        .listResourcesByLabel(target.kubeconfig, type, target.namespace, label)
        .catch(() => []);
    for (const type of ['Job', 'Secret']) {
      for (const { metadata } of (await list(type)) ?? []) {
        if (!metadata?.name?.startsWith(`flui-${kind}-`)) continue;
        await this.k8s
          .deleteResource(
            target.kubeconfig,
            type,
            metadata.name,
            target.namespace,
          )
          .catch(() => undefined);
      }
    }
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const pods = ((await list('Pod')) ?? []).filter((p: any) =>
        p?.metadata?.name?.startsWith(`flui-${kind}-`),
      );
      if (!pods.length) return;
      await new Promise((r) => setTimeout(r, 1_000));
    }
  }

  /** Null when the cluster did not answer at the end of its time. */
  private async waitForJob(
    target: DumpTarget,
    jobName: string,
    kind: 'dump' | 'load',
  ): Promise<boolean | null> {
    // Its own time runs out first, so that one that answers says how it ended.
    const deadline = Date.now() + JOB_TIMEOUT_SECONDS[kind] * 1000 + 60_000;
    let job: any = null;
    while (Date.now() < deadline) {
      job = await this.k8s
        .getResource(target.kubeconfig, 'Job', jobName, target.namespace)
        .catch(() => null);
      if ((job?.status?.succeeded ?? 0) > 0) return true;
      if ((job?.status?.failed ?? 0) > 0) return false;
      const stopped =
        kind === 'load' && (await this.whyNeverOver(target, jobName));
      if (stopped) throw new Error(stopped);
      await new Promise((r) => setTimeout(r, JOB_POLL_INTERVAL_MS));
    }
    return job ? false : null;
  }

  /** What a load waits for in vain: a part of it that was killed, or an image that does not arrive. */
  private async whyNeverOver(
    target: DumpTarget,
    jobName: string,
  ): Promise<string | null> {
    const pod = await this.podOfJob(target, jobName);
    const stopped = whyHalfStopped(pod, {
      isFerretDb: familyOf(this.family, target.image) === FERRETDB,
    });
    if (stopped) return stopped;
    const missing = pod && imageNotArriving(pod);
    if (!missing) return null;
    const events = await this.k8s
      .listEventsFor(target.kubeconfig, target.namespace, pod.metadata.name)
      .catch(() => []);
    return willNotArrive(missing, events, Date.now())
      ? `The image ${missing.image} could not be downloaded, so the backup was not restored. The backup was not changed: restore it again once the server reaches that image`
      : null;
  }

  private async podOfJob(target: DumpTarget, jobName: string): Promise<any> {
    const pods = await this.k8s
      .listResourcesByLabel(
        target.kubeconfig,
        'Pod',
        target.namespace,
        `job-name=${jobName}`,
      )
      .catch(() => []);
    return pods.at(-1);
  }

  private async jobLogs(
    target: DumpTarget,
    jobName: string,
    container: 'dump' | 'fetch' = 'dump',
  ): Promise<string> {
    const pod = await this.podOfJob(target, jobName);
    if (!pod) return '';
    return this.k8s
      .getPodLogs(
        target.kubeconfig,
        pod.metadata.name,
        target.namespace,
        container,
        200,
      )
      .catch(() => '');
  }

  async info(appId: string): Promise<{
    latestLabel: string | null;
    oldestRecoverable: string | null;
    newestRecoverable: string | null;
    backupCount: number;
    latestSizeBytes?: number | null;
  }> {
    const dest = await this.primaryDestinationFor(appId);
    const backend = this.storage.forProvider(dest.provider as any);
    const creds = this.destinations.toCredentials(dest);
    const labels = new Set<string>();
    let token: string | undefined;
    do {
      const page = await backend.listObjects(creds, dumpPrefix(appId), token);
      for (const key of page.keys) {
        const label = new RegExp(`${dumpPrefix(appId)}([^/]+)/`).exec(key)?.[1];
        if (label) labels.add(label);
      }
      token = page.hasMore ? page.continuationToken : undefined;
    } while (token);
    const sorted = [...labels].sort((a, b) => a.localeCompare(b));
    const latest = sorted.at(-1) ?? null;
    return {
      latestLabel: latest,
      oldestRecoverable: sorted[0] ? dumpLabelToIso(sorted[0]) : null,
      newestRecoverable: latest ? dumpLabelToIso(latest) : null,
      backupCount: sorted.length,
      latestSizeBytes: latest
        ? (this.sizes.get(`${appId}/${latest}`) ?? null)
        : null,
    };
  }

  private async readFrom(
    target: DumpTarget,
    script: string,
  ): Promise<string | undefined> {
    try {
      return (await this.exec(target, script)).trim().split('\n').pop();
    } catch {
      return undefined;
    }
  }

  async describeForArtifact(appId: string): Promise<ArtifactEngineFacts> {
    const target = await this.resolveTarget(appId);
    const read = (script: string) => this.readFrom(target, script);
    const identity = await read(this.family.identityScript);
    const [user = '', database = ''] = (identity ?? '').split('\t');
    const { contents, format } = this.lastBackup.get(appId) ?? {};
    return {
      engine: this.engine,
      engineVersion: await read(this.family.versionScript),
      tool: this.family.tool,
      toolVersion: await read(this.family.toolVersionScript),
      catalogSlug: this.catalogSlug,
      imageTag: target.image,
      identities: { user, database: contents?.database ?? database },
      ...(format ? { format } : {}),
      ...(contents ? { contents } : {}),
      ...(this.lastBackup.has(appId)
        ? {
            repository: {
              objectKeyPrefix: dumpPrefix(appId),
              cipher: this.lastBackup.get(appId)?.encrypted
                ? RCLONE_CRYPT_CIPHER
                : 'none',
            },
          }
        : {}),
    };
  }
}

@Injectable()
export class PostgresDumpService extends LogicalDumpEngine {
  readonly engine = 'postgres-dump';
  readonly catalogSlug = 'postgresql';
  readonly restoreStrategy = RestoreStrategy.LOGICAL_DUMP;
  readonly family = DumpFamily.POSTGRES;
}

@Injectable()
export class MariadbDumpService extends LogicalDumpEngine {
  readonly engine = 'mariadb-dump';
  readonly catalogSlug = 'mariadb';
  readonly restoreStrategy = RestoreStrategy.LOGICAL_DUMP;
  readonly family = DumpFamily.MARIADB;
}
