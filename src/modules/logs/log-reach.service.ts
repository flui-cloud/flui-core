import { Inject, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { isUUID } from 'class-validator';
import { In, IsNull, Not, Repository } from 'typeorm';
import { ApplicationEntity } from '../applications/entities/application.entity';
import { ApplicationCategory } from '../applications/enums/application-category.enum';
import { ApplicationAccessService } from '../applications/services/application-access.service';
import { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { ceilingWithholds } from '../auth/utils/credential-ceiling.util';
import { IAM_PERMISSION } from '../iam/constants/iam-permissions';
import { isShowcase } from '../iam/constants/iam-showcase';
import { principalFromUser } from '../iam/interfaces/iam.types';
import {
  POLICY_ENGINE,
  PolicyEngine,
} from '../iam/interfaces/policy-engine.interface';
import { holdsEverywhere } from '../iam/utils/holds-everywhere';
import {
  ClusterNodeEntity,
  NodeStatus,
} from '../infrastructure/clusters/entities/cluster-node.entity';
import { AlertAudienceService } from '../observability/services/alert-audience.service';

export interface LogScope {
  applications?: string[];
  servers?: string[];
  flui?: boolean;
  clusterId?: string;
}

/** What one person may read, and nothing that says there is more. */
export interface LogReach {
  applications: ApplicationEntity[];
  /** By application, in milliseconds: before then its lines may quote data that is not theirs to see. */
  linesFrom: ReadonlyMap<string, number>;
  servers: ClusterNodeEntity[];
  flui: boolean;
  /** They run the installation: its servers, and Flui itself. */
  infrastructure: boolean;
}

/**
 * Decides whose lines a person reads. An application's need access to its data.
 * A server's go to whoever hears its alerts, because they name who signs in and
 * from where. Flui's own ask for both, like the logs of its parts elsewhere.
 */
@Injectable()
export class LogReachService {
  constructor(
    @Inject(POLICY_ENGINE) private readonly policy: PolicyEngine,
    @InjectRepository(ApplicationEntity)
    private readonly applications: Repository<ApplicationEntity>,
    @InjectRepository(ClusterNodeEntity)
    private readonly nodes: Repository<ClusterNodeEntity>,
    private readonly access: ApplicationAccessService,
    private readonly audience: AlertAudienceService,
  ) {}

  /** Everything they may read, on one cluster or on all of them. */
  async all(user: AuthenticatedUser, clusterId?: string): Promise<LogReach> {
    const infrastructure = await this.runsTheInstallation(user);
    const [applications, servers, flui] = await Promise.all([
      this.applications.find({
        where: {
          deletedAt: IsNull(),
          category: Not(ApplicationCategory.SYSTEM),
          ...(clusterId && { clusterId }),
        },
      }),
      infrastructure ? this.servers(clusterId) : [],
      infrastructure && this.readsFlui(user),
    ]);
    return {
      ...(await this.open(
        user,
        await this.access.filterDataReadable(user, applications),
      )),
      servers,
      flui,
      infrastructure,
    };
  }

  /** The part of it that was asked for. What is out of reach is left out, not refused. */
  async of(user: AuthenticatedUser, asked: LogScope): Promise<LogReach> {
    const { applications, servers, flui, clusterId } = asked;
    if (!applications && !servers && flui === undefined) {
      return this.all(user, clusterId);
    }
    const infrastructure = await this.runsTheInstallation(user);
    return {
      ...(await this.open(
        user,
        await this.named(user, applications, clusterId),
      )),
      servers:
        infrastructure && servers?.length
          ? await this.servers(clusterId, servers)
          : [],
      flui: infrastructure && !!flui && (await this.readsFlui(user)),
      infrastructure,
    };
  }

  /** One server, by id, or by the name it has in its cluster. */
  async server(
    user: AuthenticatedUser,
    idOrName: string,
    clusterId?: string,
  ): Promise<ClusterNodeEntity | null | 'refused'> {
    if (!(await this.runsTheInstallation(user))) return 'refused';
    if (!isUUID(idOrName) && !clusterId) return null;
    const cluster = clusterId ? { clusterId } : {};
    return this.nodes.findOne({
      where: [
        ...(isUUID(idOrName) ? [{ id: idOrName, ...cluster }] : []),
        ...(clusterId ? [{ serverName: idOrName, clusterId }] : []),
      ],
    });
  }

  /** An application on display lets whoever may see it read its lines, once it is named. */
  private async named(
    user: AuthenticatedUser,
    ids: string[] | undefined,
    clusterId: string | undefined,
  ): Promise<ApplicationEntity[]> {
    if (!ids?.length) return [];
    const there = await this.applications.find({
      where: {
        id: In(ids),
        deletedAt: IsNull(),
        ...(clusterId && { clusterId }),
      },
    });
    const [mine, seen] = await Promise.all([
      this.access.filterDataReadable(user, there),
      ceilingWithholds(user, IAM_PERMISSION.APP_READ)
        ? []
        : this.access.filterReadable(
            user,
            there.filter((app) => isShowcase(app.tags)),
          ),
    ]);
    return [...new Set([...mine, ...seen])];
  }

  /** A copy of real data that is not prepared yet is read by nobody. */
  private async open(
    user: AuthenticatedUser,
    applications: ApplicationEntity[],
  ): Promise<Pick<LogReach, 'applications' | 'linesFrom'>> {
    const open = await this.access.openLines(user, applications);
    return {
      applications: open.map(({ app }) => app),
      linesFrom: new Map(
        open.flatMap(({ app, from }): [string, number][] =>
          from ? [[app.id, from.getTime()]] : [],
        ),
      ),
    };
  }

  private runsTheInstallation(user: AuthenticatedUser): Promise<boolean> {
    return this.audience.mayHear(user, '');
  }

  private async readsFlui(user: AuthenticatedUser): Promise<boolean> {
    if (ceilingWithholds(user, IAM_PERMISSION.DATA_ACCESS)) return false;
    return holdsEverywhere(
      this.policy,
      principalFromUser(user),
      IAM_PERMISSION.DATA_ACCESS,
    );
  }

  /** By id, or by the name they have in the cluster that is asked for. */
  private servers(
    clusterId?: string,
    named?: string[],
  ): Promise<ClusterNodeEntity[]> {
    const where = {
      status: Not(NodeStatus.DELETING),
      ...(clusterId && { clusterId }),
    };
    const ids = named?.filter((one) => isUUID(one));
    return this.nodes.find({
      where: named
        ? [
            { ...where, id: In(ids!) },
            ...(clusterId ? [{ ...where, serverName: In(named) }] : []),
          ]
        : where,
      order: { serverName: 'ASC' },
    });
  }
}
