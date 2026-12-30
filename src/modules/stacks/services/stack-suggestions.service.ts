import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ApplicationEntity } from '../../applications/entities/application.entity';
import { ApplicationCategory } from '../../applications/enums/application-category.enum';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import {
  StackLink,
  StackLinkSource,
  relatedTo,
} from '../core/stack-links.core';
import {
  StackSuggestionDto,
  StackSuggestionsResponseDto,
} from '../dto/stack-response.dto';
import { StackEntity } from '../entities/stack.entity';
import { ProjectViewsService, unitOf } from './project-views.service';
import { StackLinksService } from './stack-links.service';
import { stacksHolding } from './stack-view.util';

/** What could go with an application, by what uses what. Proposes only. */
@Injectable()
export class StackSuggestionsService {
  constructor(
    @InjectRepository(StackEntity)
    private readonly stacks: Repository<StackEntity>,
    private readonly links: StackLinksService,
    private readonly views: ProjectViewsService,
  ) {}

  /** What could go with an application. Proposes only: nothing is grouped by it. */
  async suggest(
    user: AuthenticatedUser,
    projectId: string,
    applicationId: string,
  ): Promise<StackSuggestionsResponseDto> {
    const view = await this.views.open(user, projectId);
    const [seed] = await this.views.requestedApps(user, view, [
      { applicationId },
    ]);
    const together = unitOf(view, seed).apps.filter((a) =>
      view.readable.has(a.id),
    );
    const start = new Set(together.map((a) => a.id));
    const around = await this.views.readableOn(user, seed.clusterId);
    const reasons = relatedTo([...start], await this.links.among(around));
    for (const sibling of together) {
      if (sibling.id === seed.id) continue;
      reasons.set(sibling.id, [
        {
          from: seed.id,
          to: sibling.id,
          source: StackLinkSource.SAME_INSTALL,
        },
      ]);
    }

    const byId = new Map(around.map((a) => [a.id, a]));
    const inThis = new Set(view.apps.map((a) => a.id));
    const holding = await stacksHolding(this.stacks.manager, [
      seed,
      ...around.filter((a) => reasons.has(a.id)),
    ]);
    const own = holding.get(seed.id)?.id;
    const components: StackSuggestionDto[] = [];
    const sharedDependencies: StackSuggestionDto[] = [];
    for (const [id, why] of reasons) {
      const app = byId.get(id);
      if (!app || app.category === ApplicationCategory.SYSTEM) continue;
      const stackId = holding.get(id)?.id ?? null;
      if (stackId && stackId === own) continue;
      const suggestion = suggestionDto(app, stackId, why);
      if (inThis.has(id) && !stackId) components.push(suggestion);
      else if (why.some((link) => link.to === id)) {
        sharedDependencies.push(suggestion);
      }
    }
    const byName = (a: StackSuggestionDto, b: StackSuggestionDto) =>
      a.name.localeCompare(b.name);
    components.sort(byName);
    sharedDependencies.sort(byName);
    return { applicationId, components, sharedDependencies };
  }
}

function suggestionDto(
  app: ApplicationEntity,
  stackId: string | null,
  reasons: StackLink[],
): StackSuggestionDto {
  return {
    applicationId: app.id,
    name: app.name,
    slug: app.slug,
    projectId: app.projectId ?? null,
    clusterId: app.clusterId,
    stackId,
    reasons: reasons.map((link) => ({
      source: link.source,
      fromApplicationId: link.from,
      toApplicationId: link.to,
      variable: link.variable,
    })),
  };
}
