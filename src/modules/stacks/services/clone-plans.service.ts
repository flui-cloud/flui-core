import { HttpException, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, Not } from 'typeorm';
import { ApplicationAccessService } from '../../applications/services/application-access.service';
import { ownerUserIdFor } from '../../applications/utils/application-owner.util';
import { projectNamespace } from '../../applications/utils/k8s-namespace.util';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { AppEndpointReconciliationService } from '../../dns/services/app-endpoint-reconciliation.service';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { ClustersService } from '../../infrastructure/clusters/clusters.service';
import {
  ClusterEntity,
  ClusterStatus,
} from '../../infrastructure/clusters/entities/cluster.entity';
import { ProjectEntity } from '../../projects/entities/project.entity';
import {
  SandboxTenantEntity,
  SandboxTenantState,
} from '../../sandbox/entities/sandbox-tenant.entity';
import { CloneAddress, cloneAddressOf } from '../core/clone-address.core';
import type { CarriedKey } from '../core/copy-keys.core';
import type { CopyRemap } from '../core/copy-remap.core';
import { InstanceNeed, NeedMember, needOf } from '../core/instance-room.core';
import { withOriginals } from '../core/data-keys.core';
import type { StackSnapshot } from '../core/stack-snapshot.core';
import type { Withheld } from '../data/definitions/definitions.core';
import { RealDataTarget } from '../data/real/real-data-check.service';
import { AskedKey } from '../data/real/real-data.core';
import { CloneStackDto, StackClonePlanDto } from '../dto/stack-clone.dto';
import { copyPlanDto } from '../dto/stack-copy.dto';
import { answersOf } from '../dto/stack-copy-request.dto';
import { REHEARSED_CODE } from '../executor/stack-instances.service';
import {
  STACK_INSTANCE_CLUSTER_CODE,
  STACK_INSTANCE_GUEST_AREA_CODE,
  STACK_INSTANCE_NO_ROOM_CODE,
  notBuilt,
  projectNotFound,
  stackConflict,
  stackNameTaken,
} from '../stack-errors';
import { type CopyNote, noteOf, saidIn } from '../core/copy-notes.core';
import { aboutAddresses, aboutPlace } from '../core/clone-notes.core';
import { CloneAccessService } from './clone-access.service';
import { CopyImagesService } from './copy-images.service';
import { StackCopyService } from './stack-copy.service';
import { StackMembershipService } from './stack-membership.service';
import { StacksService } from './stacks.service';

type Room = StackClonePlanDto['room'];

export interface Foreseen {
  snapshot: StackSnapshot;
  remap: CopyRemap;
  noted: CopyNote[];
  need: InstanceNeed;
  room: Room;
  /** By application of the original. */
  addresses: Map<string, CloneAddress>;
  /** By application of the original, the asker's connection to its repository. */
  connections: Map<string, string>;
  /** What it would be refused with, besides what `remap` says. */
  blocked: HttpException[];
}

/** A code that gives names somebody already has is changed for another. */
const CODES = 3;

/** What a permanent copy would be, and whatever stands in its way. Nothing is made here. */
@Injectable()
export class ClonePlansService {
  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly stacks: StacksService,
    private readonly copies: StackCopyService,
    private readonly images: CopyImagesService,
    private readonly access: ApplicationAccessService,
    private readonly membership: StackMembershipService,
    private readonly clusters: ClustersService,
    private readonly own: CloneAccessService,
    private readonly routes: AppEndpointReconciliationService,
  ) {}

  async foresee(
    user: AuthenticatedUser,
    projectId: string,
    stackId: string,
    dto: CloneStackDto,
    newCode: () => string,
    dataKeys?: AskedKey[],
  ): Promise<Foreseen> {
    const source = await this.stacks.get(user, projectId, stackId);
    const place = {
      projectId: dto.projectId ?? projectId,
      clusterId: dto.clusterId ?? source.clusterId,
    };
    await this.access.assertCanInProject(
      user,
      IAM_PERMISSION.APP_CREATE,
      place,
    );
    const project = await this.db.manager.findOne(ProjectEntity, {
      where: { id: place.projectId },
    });
    if (!project) throw projectNotFound(place.projectId);
    const answers = withOriginals(answersOf(dto.answers), dataKeys);
    let found: { snapshot: StackSnapshot; remap: CopyRemap };
    for (let i = 0; i < CODES; i++) {
      found = await this.copies.foresee(user, projectId, stackId, {
        destination: {
          kind: 'clone',
          code: newCode(),
          namespace: projectNamespace(project.slug),
          ...place,
          dependencyChoices: dto.dependencyChoices,
        },
        versions: dto.versions?.map(({ component, from, ref }) => ({
          component,
          from,
          ref,
        })),
        answers,
        carries: originalsIn(dataKeys),
      });
      if (!found.remap.clashes.length) break;
    }
    const { snapshot, remap } = found;
    remap.refused.push(...unreviewed(remap));
    const own = await this.own.check(user.userId, snapshot);
    remap.refused.push(...own.refused);
    const elsewhere = remap.refused.length
      ? { refused: [], noted: [] }
      : await this.images.check(
          snapshot,
          remap,
          ownerUserIdFor(user.userId),
          true,
        );
    remap.refused.push(...elsewhere.refused);
    const need = needOf(
      snapshot.components.map(
        ({ configuration, pooler }) =>
          ({ ...(configuration as object), pooler }) as unknown as NeedMember,
      ),
    );
    const blocked = [
      ...(await this.nameTaken(place.projectId, dto.name)),
      ...(await this.guestArea(place.projectId)),
      ...remap.components
        .filter((c) => c.version && !c.version.image)
        .map(({ version, source: { label } }) => notBuilt(label, version)),
    ];
    const notReady = await this.notReady(place.clusterId);
    if (notReady) blocked.push(notReady);
    const { room, refused } = notReady
      ? { room: null, refused: null }
      : await this.roomFor(place.clusterId, need);
    if (refused) blocked.push(refused);
    return {
      snapshot,
      remap,
      noted: elsewhere.noted,
      need,
      room,
      blocked,
      addresses: await this.addressesOf(snapshot, place.clusterId),
      connections: own.connections,
    };
  }

  private async addressesOf(
    snapshot: StackSnapshot,
    clusterId: string,
  ): Promise<Map<string, CloneAddress>> {
    const cluster = await this.db.manager.findOne(ClusterEntity, {
      where: { id: clusterId },
    });
    const signIn =
      !!cluster &&
      !!(await this.routes.resolveGatewayForwardAuthAddress(
        { id: snapshot.source.stackId },
        cluster,
      ));
    return new Map(
      snapshot.components.map((c) => [
        c.applicationId,
        cloneAddressOf(c, signIn),
      ]),
    );
  }

  private async nameTaken(
    projectId: string,
    name: string,
  ): Promise<HttpException[]> {
    const taken = await this.membership.findByName(projectId, name);
    return taken ? [stackNameTaken(name)] : [];
  }

  /** A guest's area is one space with a quota of its own, and is emptied when the trial ends. */
  private async guestArea(projectId: string): Promise<HttpException[]> {
    const area = await this.db.manager.findOne(SandboxTenantEntity, {
      where: { projectId, state: Not(SandboxTenantState.EXPIRED) },
    });
    if (!area) return [];
    return [
      stackConflict(
        STACK_INSTANCE_GUEST_AREA_CODE,
        'A stack cannot be copied into a trial area.',
      ),
    ];
  }

  private async notReady(clusterId: string): Promise<HttpException | null> {
    const cluster = await this.db.manager.findOne(ClusterEntity, {
      where: { id: clusterId },
    });
    if (cluster?.status === ClusterStatus.READY) return null;
    return stackConflict(
      STACK_INSTANCE_CLUSTER_CODE,
      cluster
        ? `The cluster ${cluster.name} is not ready (${cluster.status}), so nothing new can be put on it.`
        : 'This cluster does not exist.',
    );
  }

  /** The question any install is asked. Nothing is held: who comes first gets the room. */
  async roomFor(
    clusterId: string,
    need: InstanceNeed,
  ): Promise<{ room: Room; refused: HttpException | null }> {
    const check = await this.clusters
      .checkResourceAvailability(
        clusterId,
        need.cpuMillicores,
        need.peakMemoryMi,
        1,
      )
      .catch(() => null);
    if (!check) {
      return {
        room: null,
        refused: stackConflict(
          STACK_INSTANCE_CLUSTER_CODE,
          'The cluster does not answer, so Flui cannot tell whether there is room on it. Try again once it does.',
        ),
      };
    }
    if (check.canDeploy) {
      const grows = check.reason === 'autoscaling_pending';
      return { room: grows ? 'new_server' : 'now', refused: null };
    }
    const why =
      check.reasonMessage ??
      `Free now: ${check.available.cpu} of CPU and ${check.available.memory} of memory.`;
    return {
      room: 'none',
      refused: stackConflict(
        STACK_INSTANCE_NO_ROOM_CODE,
        `There is no room on this cluster for the copy: it needs about ${need.cpuMillicores}m of CPU and up to ${need.peakMemoryMi}Mi of memory. ${why}`,
      ),
    };
  }
}

export function planned(
  { snapshot, remap, need, room, blocked, noted, addresses }: Foreseen,
  /** With the data of the original: why something else of it does not come along. */
  withheld?: ReadonlyMap<string, Withheld | null>,
): StackClonePlanDto {
  const plan = copyPlanDto(snapshot, remap, withheld, addresses);
  const { destination } = remap;
  return {
    ...plan,
    possible: plan.possible && !blocked.length,
    closedNetwork: false,
    projectId: destination.projectId,
    clusterId: destination.clusterId,
    reachesOriginal: destination.clusterId === snapshot.source.clusterId,
    need: {
      cpuMillicores: need.cpuMillicores,
      memoryMi: need.peakMemoryMi,
      storageMi: need.storageMi,
    },
    room,
    ...saidIn([
      ...plan.noted,
      ...noted,
      ...aboutPlace(snapshot, remap, !!withheld),
      ...aboutAddresses(remap, addresses),
      noteOf(
        'name_code',
        `Every name ends with a code Flui chooses when the copy is made; ${REHEARSED_CODE} stands in for it here.`,
      ),
    ]),
    blocked: blocked.map((error) => ({
      code: (error.getResponse() as { code: string }).code,
      message: error.message,
    })),
  };
}

/** The keys of the original it is given. */
export const originalsIn = (asked: AskedKey[] = []): CarriedKey[] =>
  asked
    .filter((k) => k.use === 'original')
    .map(({ component, variable }) => ({ component, variable }));

export const targetOf = (
  { snapshot, remap }: Foreseen,
  { dependencyChoices }: CloneStackDto,
): RealDataTarget => ({
  snapshot,
  versions: remap.components.flatMap((c) => c.version ?? []),
  projectId: remap.destination.projectId,
  clusterId: remap.destination.clusterId,
  dependencyChoices,
  permanent: true,
});

/** Its space is that of the project's own applications, with nothing to keep unreviewed code in. */
const unreviewed = ({ components }: CopyRemap) =>
  components
    .filter((c) => c.version?.from === 'pull_request')
    .map(({ source }) => ({
      component: source.label,
      field: null,
      reason:
        'A permanent copy does not run the code of a pull request. Merge it first, or try it in a temporary instance.',
    }));
