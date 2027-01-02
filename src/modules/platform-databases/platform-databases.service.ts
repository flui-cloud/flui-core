import {
  ConflictException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository, MoreThan } from 'typeorm';
import { BackupJobEntity } from '../backups/entities/backup-job.entity';
import { BackupPolicyEntity } from '../backups/entities/backup-policy.entity';
import { BackupJobStatus } from '../backups/enums/backup-job.enum';
import { RestoreJobStatus } from '../backups/enums/restore-job.enum';
import { RestoreJobEntity } from '../backups/entities/restore-job.entity';
import { BackupEngineClass } from '../backups/enums/backup-engine-class.enum';
import { ClusterEntity } from '../infrastructure/clusters/entities/cluster.entity';
import { NodeType } from '../infrastructure/clusters/entities/cluster-node.entity';
import {
  LIVE_CONTROL_ORDER,
  liveControlWhere,
} from '../infrastructure/clusters/utils/live-control-cluster.util';
import {
  InfrastructureOperationEntity,
  OperationStatus,
} from '../infrastructure/servers/entities/infrastructure-operations.entity';
import { KubernetesService } from '../infrastructure/shared/services/kubernetes.service';
import { HostScriptService } from '../name-servers/host-script.service';
import { EncryptionService } from '../shared/encryption/services/encryption.service';
import {
  PlatformDatabasesView,
  earlierCopiesIn,
  viewOf,
} from './platform-databases.core';
import {
  DATABASES_NAMESPACE,
  MOVE_RECORD,
  dropScript,
  startScript,
} from './platform-databases.scripts';

const PURPOSE = 'databases';

interface Home {
  kubeconfig: string;
  server: string;
}

/**
 * Where Flui's own databases are, and the move from the shared volume to the
 * disk of the server. The move itself is a service of that server: this one is
 * off while it runs, and reads afterwards what it left written.
 */
const SILENT_AFTER_MS = 6 * 60 * 60 * 1000;

@Injectable()
export class PlatformDatabasesService {
  private readonly logger = new Logger(PlatformDatabasesService.name);

  constructor(
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    @InjectRepository(InfrastructureOperationEntity)
    private readonly operations: Repository<InfrastructureOperationEntity>,
    @InjectRepository(BackupPolicyEntity)
    private readonly policies: Repository<BackupPolicyEntity>,
    @InjectRepository(BackupJobEntity)
    private readonly backups: Repository<BackupJobEntity>,
    @InjectRepository(RestoreJobEntity)
    private readonly restores: Repository<RestoreJobEntity>,
    private readonly kube: KubernetesService,
    private readonly encryption: EncryptionService,
    private readonly hosts: HostScriptService,
  ) {}

  async view(): Promise<PlatformDatabasesView> {
    return (await this.look(await this.home())).view;
  }

  async move(by: string | null): Promise<PlatformDatabasesView> {
    const home = await this.home();
    const { view } = await this.look(home);
    if (view.place === 'server') return view;
    if (!view.canMove) {
      throw new ConflictException(
        view.whyNot ?? 'The databases cannot be moved now.',
      );
    }
    this.logger.log(
      `Moving the databases of Flui to its server, asked by ${by}`,
    );
    const said = await this.hosts.run(
      home.kubeconfig,
      home.server,
      startScript(new Date()),
      PURPOSE,
    );
    if (said.includes('BUSY')) {
      throw new ConflictException('The databases are already moving.');
    }
    if (!said.includes('STARTED')) {
      throw new ServiceUnavailableException(
        'The server did not start the move. Nothing was changed.',
      );
    }
    return {
      ...view,
      canMove: false,
      whyNot: 'They are moving now.',
      move: {
        state: 'checking',
        says: 'Checking the server.',
        startedAt: new Date().toISOString(),
        changedAt: new Date().toISOString(),
      },
    };
  }

  /** Only once they run from the disk of the server. */
  async dropEarlierCopies(): Promise<PlatformDatabasesView> {
    const home = await this.home();
    const { view, earlier } = await this.look(home);
    if (view.place !== 'server') {
      throw new ConflictException(
        'The databases do not run on the disk of the server: these are not copies.',
      );
    }
    if (earlier.length === 0) return view;
    const said = await this.hosts.run(
      home.kubeconfig,
      home.server,
      dropScript(earlier),
      PURPOSE,
    );
    const left = earlier.filter((one) => !said.includes(`DROPPED ${one}`));
    return { ...view, earlierCopies: left.length > 0 };
  }

  private async look(
    home: Home,
  ): Promise<{ view: PlatformDatabasesView; earlier: string[] }> {
    const { coreApi } = this.kube.getKubeClient(home.kubeconfig);
    const [volumes, record, busy, lastBackupAt] = await Promise.all([
      coreApi.listPersistentVolume().then((all) => all.items),
      this.kube.readObject(
        home.kubeconfig,
        'v1',
        'ConfigMap',
        MOVE_RECORD,
        DATABASES_NAMESPACE,
      ),
      this.underWay(),
      this.lastBackupAt(),
    ]);
    return {
      view: viewOf({
        volumes,
        record: record?.data,
        busy,
        lastBackupAt,
        now: Date.now(),
      }),
      earlier: earlierCopiesIn(volumes),
    };
  }

  private async underWay(): Promise<number> {
    // One that stopped reporting long ago is a record left open, not work.
    const updatedAt = MoreThan(new Date(Date.now() - SILENT_AFTER_MS));
    const counts = await Promise.all([
      this.operations.count({
        where: {
          status: In([OperationStatus.PENDING, OperationStatus.IN_PROGRESS]),
          updatedAt,
        },
      }),
      this.backups.count({
        where: { status: BackupJobStatus.RUNNING, updatedAt },
      }),
      this.restores.count({
        where: {
          status: In([RestoreJobStatus.PENDING, RestoreJobStatus.RESTORING]),
          updatedAt,
        },
      }),
    ]);
    return counts.reduce((all, one) => all + one, 0);
  }

  private async lastBackupAt(): Promise<Date | null> {
    const policies = await this.policies.find({
      where: { engineClass: BackupEngineClass.PLATFORM },
      select: ['id'],
    });
    if (policies.length === 0) return null;
    const last = await this.backups.findOne({
      where: {
        policyId: In(policies.map((one) => one.id)),
        status: BackupJobStatus.COMPLETED,
      },
      order: { finishedAt: 'DESC' },
    });
    return last?.finishedAt ?? null;
  }

  private async home(): Promise<Home> {
    const cluster = await this.clusters.findOne({
      where: liveControlWhere(),
      order: LIVE_CONTROL_ORDER,
      relations: ['nodes'],
    });
    const server = cluster?.nodes?.find(
      (one) => one.nodeType === NodeType.MASTER,
    )?.serverName;
    if (!cluster?.kubeconfigEncrypted || !server) {
      throw new ServiceUnavailableException(
        'Flui cannot reach the server it runs on.',
      );
    }
    return {
      kubeconfig: this.encryption.decrypt(cluster.kubeconfigEncrypted),
      server,
    };
  }
}
