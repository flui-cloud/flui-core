import { ApplicationAccessService } from '../../applications/services/application-access.service';
import { OpenStopsService } from '../data/real/open-stops.service';
import { ProjectViewsService } from '../services/project-views.service';
import { StackLinksService } from '../services/stack-links.service';
import { StackMembershipService } from '../services/stack-membership.service';
import { StackNoticesService } from '../services/stack-notices.service';
import { StackSuggestionsService } from '../services/stack-suggestions.service';
import { StacksService } from '../services/stacks.service';

type StacksParts = [
  stacks: never,
  apps: never,
  installs: never,
  projects: never,
  access: ApplicationAccessService,
  membership: StackMembershipService,
  links: StackLinksService,
  fence: never,
  openStops: OpenStopsService,
];

/** The stacks as the module puts them together, over what a test hands in. */
export function wireStacks(
  ...[
    stacks,
    apps,
    installs,
    projects,
    access,
    membership,
    links,
    fence,
    openStops,
  ]: StacksParts
): StacksService {
  const views = new ProjectViewsService(apps, installs, projects, access);
  return new StacksService(
    stacks,
    access,
    membership,
    fence,
    views,
    new StackSuggestionsService(stacks, links, views),
    new StackNoticesService(stacks, links, openStops, views),
  );
}
