import {
  BadRequestException,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Repository } from 'typeorm';
import { ApplicationEntity } from '../../../applications/entities/application.entity';
import { ApplicationAccessService } from '../../../applications/services/application-access.service';
import { ownerUserIdFor } from '../../../applications/utils/application-owner.util';
import { AuthenticatedUser } from '../../../auth/interfaces/authenticated-user.interface';
import { ClusterEntity } from '../../../infrastructure/clusters/entities/cluster.entity';
import { IAM_PERMISSION } from '../../../iam/constants/iam-permissions';
import { EncryptionService } from '../../../shared/encryption/services/encryption.service';
import type { StackSnapshot } from '../../core/stack-snapshot.core';
import { stackCopyRefused } from '../../stack-errors';
import { type RealDataTarget } from './real-data-target.core';
import {
  allOf,
  keysOfTaken,
  settledIn,
  takenIn,
  whyNoChoice,
} from './data-choice.core';
import { copiedIn, loadsBackups } from './engines/engines.core';
import { StopCheck, USUAL_CLOSING_SECONDS } from './original-stop.core';
import { BackupDataService } from './backup-data.service';
import { TAKES_BACKUPS } from './asking-person.service';
import { type Offered } from './offers.core';
import { DataChoice, type NoNewBackup } from './real-data.core';

const MAY_NOT_TAKE: NoNewBackup = {
  code: 'not_allowed',
  reason:
    'You may not have this database backed up: that needs the right to change it. Choose a backup that is there already, or ask somebody who may.',
};

/** Who may have the data of the original copied, and what of it is shown to whom. */
@Injectable()
export class RealDataAccessService {
  constructor(
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    @InjectRepository(ClusterEntity)
    private readonly clusters: Repository<ClusterEntity>,
    private readonly access: ApplicationAccessService,
    private readonly encryption: EncryptionService,
    private readonly backups: BackupDataService,
  ) {}

  /** Asked before anything is said about the data: a person, who may copy all of it. */
  async assertMay(
    user: AuthenticatedUser,
    { snapshot, projectId, clusterId, permanent }: RealDataTarget,
    asked?: DataChoice[],
  ): Promise<ApplicationEntity[]> {
    assertPerson(user);
    if (!copiedIn(snapshot).length) {
      throw stackCopyRefused([
        {
          component: snapshot.source.name,
          field: null,
          reason:
            'It has no data with a volume of its own that Flui can copy while it runs.',
        },
      ]);
    }
    const wrong = whyNoChoice(snapshot, asked);
    if (wrong) throw new BadRequestException(wrong);
    const sources = await this.applications.find({
      where: {
        id: In(snapshot.components.map((c) => c.applicationId)),
        deletedAt: IsNull(),
      },
    });
    const gone = snapshot.components.find(
      (c) => !sources.some((a) => a.id === c.applicationId),
    );
    if (gone) {
      throw stackCopyRefused([
        {
          component: gone.label,
          field: null,
          reason: 'It no longer exists in the original.',
        },
      ]);
    }
    // With nothing to copy it is still told what could be, to who may copy it.
    const reads = readIn(
      snapshot,
      takenIn(snapshot, asked).length ? asked : allOf(snapshot),
    );
    await this.access.assertCanCopyData(
      user,
      sources.filter((a) => reads.has(a.id)),
      { projectId, clusterId, ...(permanent ? {} : { instance: {} }) },
    );
    for (const { component } of settledIn(snapshot, asked).filter(
      (c) => c.fresh,
    )) {
      const source = sources.find((a) => a.id === component.applicationId);
      await this.access.assertCan(user, TAKES_BACKUPS, source);
    }
    return sources;
  }

  /**
   * Asked before what was saved of it is put back, which needs nothing of the
   * original: what is gone meanwhile only has nobody of its own to ask about.
   * `copied` are the applications of the instance the saved copy had filled.
   */
  async assertMayPutBack(
    user: AuthenticatedUser,
    snapshot: StackSnapshot,
    { id, ...place }: { id: string; projectId: string; clusterId: string },
    copied: string[],
  ): Promise<void> {
    assertPerson(user);
    const members = await this.applications.find({
      where: { stackInstanceId: id, id: In(copied) },
      select: { id: true, componentName: true },
    });
    const filled = snapshot.components.filter((c) =>
      members.some((m) => m.componentName === c.name),
    );
    const all = allOf(snapshot);
    // One that is not among those Flui copies now would be asked about by nobody.
    const isKnown =
      filled.length > 0 &&
      filled.length === copied.length &&
      filled.every((c) => all.some((a) => a.component === c.label));
    const asked = all.map(
      ({ component }): DataChoice => ({
        component,
        use: filled.some((c) => c.label === component) ? 'copy' : 'empty',
      }),
    );
    const reads = [...readIn(snapshot, isKnown ? asked : all)];
    const known = await this.applications.find({ where: { id: In(reads) } });
    if (known.length) {
      await this.access.assertCanCopyData(user, known, {
        ...place,
        instance: {},
      });
    }
    if (known.length < reads.length) {
      await this.access.assertCanInProject(
        user,
        IAM_PERMISSION.DATA_COPY,
        place,
      );
    }
  }

  async whoMayNotStop(
    user: AuthenticatedUser,
    stopped: ApplicationEntity[],
  ): Promise<StopCheck | null> {
    for (const app of stopped) {
      if (await this.access.can(user, IAM_PERMISSION.SCALE_EXECUTE, app)) {
        continue;
      }
      return {
        inTheWay: {
          why: `You may not stop "${app.componentName ?? app.name}". Ask somebody who may to make this copy.`,
        },
        closingSeconds: USUAL_CLOSING_SECONDS,
        noted: [],
      };
    }
    return null;
  }

  /** Null when nothing can be asked there: a backup is read without its original. */
  async kubeconfigThere(clusterId: string): Promise<string | null> {
    const cluster = await this.clusters.findOne({ where: { id: clusterId } });
    return cluster?.kubeconfigEncrypted
      ? this.encryption.decrypt(cluster.kubeconfigEncrypted)
      : null;
  }

  /** By the application of the original. That there are backups is said only to who may copy what is in them. */
  async offeredTo(
    user: AuthenticatedUser,
    { snapshot, projectId, clusterId, permanent }: RealDataTarget,
    sources: ApplicationEntity[],
  ): Promise<Map<string, Offered>> {
    const to = {
      projectId,
      clusterId,
      ...(permanent ? {} : { instance: {} }),
    };
    const offered = new Map<string, Offered>();
    for (const { applicationId: id } of copiedIn(snapshot).filter(
      loadsBackups,
    )) {
      const source = sources.find((a) => a.id === id);
      if (
        !(await isAllowed(this.access.assertCanCopyData(user, [source], to)))
      ) {
        continue;
      }
      offered.set(id, {
        backups: await this.backups.offered(id),
        whyNoNew: await this.whyNoNew(user, source, clusterId),
      });
    }
    return offered;
  }

  /** The same that would refuse it, asked before anybody asks for one. */
  private async whyNoNew(
    user: AuthenticatedUser,
    source: ApplicationEntity,
    clusterId: string,
  ): Promise<NoNewBackup | null> {
    if (
      !(await isAllowed(this.access.assertCan(user, TAKES_BACKUPS, source)))
    ) {
      return MAY_NOT_TAKE;
    }
    const isReachable =
      clusterId === source.clusterId ||
      !!(await this.kubeconfigThere(source.clusterId));
    return this.backups.whyNoNew(source, isReachable);
  }
}

export const isAllowed = (asked: Promise<void>): Promise<boolean> =>
  asked.then(
    () => true,
    (error) => {
      if (error instanceof ForbiddenException) return false;
      throw error;
    },
  );

function assertPerson(user: AuthenticatedUser): void {
  if (!ownerUserIdFor(user.userId)) {
    throw new ForbiddenException(
      'The data of the original is only given to a person, and this key is of a service.',
    );
  }
  if (user.temporaryInstancesOnly) {
    throw new ForbiddenException(
      'This key is limited to temporary instances, so it cannot read the data of the original.',
    );
  }
}

/** The applications whose data or keys a copy of real data reads. */
const readIn = (
  snapshot: StackSnapshot,
  asked: DataChoice[] | undefined,
): Set<string> => {
  const taken = takenIn(snapshot, asked);
  return new Set(
    [...taken, ...keysOfTaken(snapshot, taken)].map((c) => c.applicationId),
  );
};
