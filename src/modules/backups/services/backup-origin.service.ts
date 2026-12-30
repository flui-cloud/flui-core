import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import type { V1Container, V1Pod } from '@kubernetes/client-node';
import { repositoryOf } from '../../../common/utils/image-repository';
import { parseStorageQuantityToBytes } from '../../../common/utils/storage-quantity.util';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { digestIn } from '../../applications/utils/image-digest.util';
import { ClusterEntity } from '../../infrastructure/clusters/entities/cluster.entity';
import { KubernetesService } from '../../infrastructure/shared/services/kubernetes.service';
import { runningPodForDatabase } from '../../infrastructure/shared/utils/database-pod.util';
import { EncryptionService } from '../../shared/encryption/services/encryption.service';

/** What a database ran on when its backup was taken, for one made elsewhere from it. */
export interface BackupOrigin {
  /** `repository@sha256:…`, on whatever registry it came from. */
  image?: string;
  volumeBytes?: number;
  /** What its files took, which a restore needs room for: its volume may be far larger. */
  usedBytes?: number;
}

const READ_WITHIN_MS = 5_000;
/** Many files take long to add up, and the rest is not lost for that. */
const MEASURED_WITHIN_SECONDS = 3;
const HA_CONTAINER = 'postgres';
const DATA_FOLDERS = ['/var/lib/postgresql/data', '/var/lib/mysql'];
/** A registry, a port and a path: an address with a user in it is none of these. */
const REPOSITORY =
  /^[a-z0-9][a-z0-9.-]*(:\d{1,5}(?=\/))?(\/[a-z0-9][a-z0-9._-]*)*$/;

@Injectable()
export class BackupOriginService {
  private readonly logger = new Logger(BackupOriginService.name);

  constructor(
    @InjectRepository(ApplicationEntity)
    private readonly apps: Repository<ApplicationEntity>,
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    private readonly encryption: EncryptionService,
    private readonly k8s: KubernetesService,
  ) {}

  /** Never fails, and is not waited for: a backup is whole without it. */
  async read(appId: string): Promise<BackupOrigin | undefined> {
    let timer: NodeJS.Timeout;
    const late = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), READ_WITHIN_MS);
    });
    try {
      return await Promise.race([this.look(appId), late]);
    } catch (err: any) {
      this.logger.warn(`Origin of app=${appId} not read: ${err?.message}`);
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  private async look(appId: string): Promise<BackupOrigin | undefined> {
    const app = await this.apps.findOne({ where: { id: appId } });
    const cluster = await this.clusters.findOne({
      where: { id: app.clusterId },
    });
    const kubeconfig = this.encryption.decrypt(cluster.kubeconfigEncrypted);
    const pods = await this.k8s.listPodsByLabel(
      kubeconfig,
      app.k8sNamespace,
      `flui-app-id=${appId}`,
    );
    const pod = runningPodForDatabase(
      pods.filter((p) => !p.metadata?.deletionTimestamp),
    );
    const containers = pod?.spec?.containers ?? [];
    const database =
      containers.find((c) => c.name === app.slug) ??
      containers.find((c) => c.name === HA_CONTAINER) ??
      containers[0];
    if (!database) return undefined;
    const image = imageRunning(pod, database);
    const volume = dataVolumeOf(pod, database);
    const [volumeBytes, usedBytes] = await Promise.all([
      volume ? this.sizeOf(kubeconfig, app.k8sNamespace, volume) : 0,
      this.usedBy(kubeconfig, app.k8sNamespace, appId, database),
    ]);
    if (!image && !volumeBytes && !usedBytes) return undefined;
    return {
      ...(image ? { image } : {}),
      ...(volumeBytes ? { volumeBytes } : {}),
      ...(usedBytes ? { usedBytes } : {}),
    };
  }

  private async usedBy(
    kubeconfig: string,
    namespace: string,
    appId: string,
    database: V1Container,
  ): Promise<number> {
    const folder = dataFolderOf(database);
    if (!folder) return 0;
    try {
      const out = await this.k8s.execInPod(
        kubeconfig,
        namespace,
        `flui-app-id=${appId}`,
        database.name,
        [
          'sh',
          '-c',
          `timeout ${MEASURED_WITHIN_SECONDS} du -sk "$1" 2>/dev/null | tail -n 1 | cut -f 1`,
          'sh',
          folder,
        ],
      );
      return Number.parseInt(out, 10) * 1024 || 0;
    } catch {
      return 0;
    }
  }

  private async sizeOf(
    kubeconfig: string,
    namespace: string,
    volume: string,
  ): Promise<number> {
    const claim = await this.k8s
      .getResource(kubeconfig, 'PersistentVolumeClaim', volume, namespace)
      .catch(() => null);
    return parseStorageQuantityToBytes(
      claim?.status?.capacity?.storage ??
        claim?.spec?.resources?.requests?.storage,
    );
  }
}

function imageRunning(pod: V1Pod, { name, image }: V1Container) {
  const reported = byDigest(
    pod.status?.containerStatuses
      ?.find((s) => s.name === name)
      ?.imageID?.replace(/^docker-pullable:\/\//, ''),
  );
  const asked = byDigest(image);
  return reported && repositoryOf(reported) === repositoryOf(image ?? '')
    ? reported
    : (asked ?? reported);
}

/** Null when it cannot be downloaded by what is written there. */
function byDigest(ref: string | undefined): string | null {
  const digest = digestIn(ref);
  if (!digest) return null;
  const name = ref.slice(0, -(digest.length + 1));
  const colon = name.lastIndexOf(':');
  const repository =
    colon > name.lastIndexOf('/') ? name.slice(0, colon) : name;
  return REPOSITORY.test(repository) ? `${repository}@${digest}` : null;
}

/** On a volume: what is written elsewhere is not its data. */
function dataFolderOf({ env, volumeMounts }: V1Container): string | undefined {
  const told = env?.find((e) => e.name === 'PGDATA')?.value;
  const paths = (volumeMounts ?? []).map((m) =>
    m.mountPath.replace(/\/+$/, ''),
  );
  return (told ? [told] : DATA_FOLDERS).find((folder) =>
    paths.some((path) => path && `${folder}/`.startsWith(`${path}/`)),
  );
}

/** Its only volume, or the one that has its data folder. */
function dataVolumeOf(pod: V1Pod, database: V1Container): string | undefined {
  const mounted = (database.volumeMounts ?? []).flatMap((mount) => {
    const claim = pod.spec?.volumes?.find((v) => v.name === mount.name)
      ?.persistentVolumeClaim?.claimName;
    return claim
      ? [{ claim, path: mount.mountPath.replace(/(?<!\/)\/+$/, '') }]
      : [];
  });
  if (new Set(mounted.map((m) => m.claim)).size < 2) return mounted[0]?.claim;
  const told = database.env?.find((e) => e.name === 'PGDATA')?.value;
  const holds = (folder: string) =>
    mounted
      .filter(({ path }) => `${folder}/`.startsWith(`${path}/`))
      .sort((a, b) => b.path.length - a.path.length)[0]?.claim;
  return (told ? [told] : DATA_FOLDERS).map(holds).find(Boolean);
}
