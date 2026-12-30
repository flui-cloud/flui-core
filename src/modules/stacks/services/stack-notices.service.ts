import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { formatUtcMoment } from '../../backups/utils/backup-cron.util';
import { StackNoticeDto, StackNoticeKind } from '../dto/stack-response.dto';
import { StackEntity } from '../entities/stack.entity';
import {
  OpenStopsService,
  isHeldBy,
  isPastItsTime,
} from '../data/real/open-stops.service';
import { copiesOf } from '../release-hold';
import { ProjectViewsService, type ProjectView } from './project-views.service';
import { StackLinksService } from './stack-links.service';
import { SharedApps, isMember } from './stack-view.util';

/** What whoever looks at a stack should know about it. */
@Injectable()
export class StackNoticesService {
  constructor(
    @InjectRepository(StackEntity)
    private readonly stacks: Repository<StackEntity>,
    private readonly links: StackLinksService,
    private readonly openStops: OpenStopsService,
    private readonly views: ProjectViewsService,
  ) {}

  async of(
    user: AuthenticatedUser,
    stack: StackEntity,
    view: ProjectView,
    shared: SharedApps,
  ): Promise<StackNoticeDto[]> {
    return [
      ...(await this.stopNotices(stack.id)),
      ...(await this.undeclaredLinks(user, stack, view)),
      ...stack.sharedDependencies
        .filter((d) => d.applicationId && !shared.live.has(d.applicationId))
        .map((d) => ({
          kind: StackNoticeKind.DEPENDENCY_GONE,
          message: `The shared dependency "${d.name}" was deleted. Remove it from the stack or point it at another application.`,
        })),
      ...view.apps
        .filter(
          (a) =>
            a.stackId === stack.id &&
            !isMember(stack, a) &&
            view.readable.has(a.id),
        )
        .map((a) => ({
          kind: StackNoticeKind.COMPONENT_MOVED,
          message: `"${a.name}" was moved to another cluster and is no longer part of this stack.`,
          applicationId: a.id,
        })),
    ];
  }

  /** What a copy of it does to its applications now, whoever asked for that copy. */
  private async stopNotices(stackId: string): Promise<StackNoticeDto[]> {
    const copies = await copiesOf(this.stacks.manager, stackId);
    const notices: StackNoticeDto[] = [];
    const held = await Promise.all(
      copies.filter(isHeldBy).map(async (copy) => ({
        copy,
        left: isPastItsTime(copy)
          ? await this.openStops.look(copy)
          : ('in-time' as const),
      })),
    );
    for (const { copy, left } of held) {
      if (left === 'back') continue;
      const since = formatUtcMoment(new Date(copy.data.real.stop.at));
      const until = formatUtcMoment(new Date(copy.data.real.stop.until));
      notices.push({
        kind: StackNoticeKind.STOPPED_FOR_COPY,
        ...(copy.isPermanent ? {} : { instanceId: copy.id }),
        message: {
          'in-time': `Since ${since} applications of this stack are stopped, while the last of their data is copied. They start again by ${until}. One that keeps files waits until its last program has closed.`,
          stopped: `Applications of this stack were stopped at ${since}, while the last of their data was copied. They were to start again by ${until}, and not all of them did. Flui goes on trying.`,
          unseen: `Applications of this stack were stopped at ${since}, while the last of their data was copied, to start again by ${until}. Flui cannot see whether they did, because their cluster does not answer.`,
        }[left],
      });
    }
    return notices;
  }

  private async undeclaredLinks(
    user: AuthenticatedUser,
    stack: StackEntity,
    view: ProjectView,
  ): Promise<StackNoticeDto[]> {
    const members = new Set(
      view.apps
        .filter((a) => isMember(stack, a) && view.readable.has(a.id))
        .map((a) => a.id),
    );
    if (members.size === 0) return [];
    const around = await this.views.readableOn(user, stack.clusterId);
    const byId = new Map(around.map((a) => [a.id, a]));
    const declared = new Set(
      stack.sharedDependencies.map((d) => d.applicationId),
    );
    const notices = new Map<string, StackNoticeDto>();
    for (const link of await this.links.among(around, members)) {
      const pair = `${link.from}>${link.to}`;
      if (members.has(link.to) || declared.has(link.to)) continue;
      if (notices.has(pair)) continue;
      const named = link.variable ? ` through ${link.variable}` : '';
      notices.set(pair, {
        kind: StackNoticeKind.UNDECLARED_LINK,
        message: `"${byId.get(link.from)!.name}" uses "${byId.get(link.to)!.name}"${named}, which is not in this stack. Add it as a component or as a shared dependency.`,
        applicationId: link.from,
        linkedApplicationId: link.to,
        variable: link.variable,
      });
    }
    return [...notices.values()];
  }
}
