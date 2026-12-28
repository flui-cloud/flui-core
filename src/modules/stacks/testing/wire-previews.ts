import { PreviewBuildsService } from '../../preview-builds/services/preview-builds.service';
import { PreviewPullRequestsService } from '../../preview-builds/services/preview-pull-requests.service';
import { ActingPersonService } from '../previews/acting-person.service';
import { AffectedPreviewsService } from '../previews/affected-previews.service';
import { AskedPreviewsService } from '../previews/asked-previews.service';
import { ClosedPullRequestsService } from '../previews/closed-pull-requests.service';
import { CurrentStackService } from '../previews/current-stack.service';
import { LivePreviewsService } from '../previews/live-previews.service';
import { OpenPullRequestsService } from '../previews/open-pull-requests.service';
import { PreviewCommentsService } from '../previews/preview-comments.service';
import { PreviewCopiesService } from '../previews/preview-copies.service';
import { PreviewPersonService } from '../previews/preview-person.service';
import { PreviewPlaceService } from '../previews/preview-place.service';
import { PullRequestBuildsService } from '../previews/pull-request-builds.service';
import { PullRequestInstancesService } from '../previews/pull-request-instances.service';
import { PullRequestRowsService } from '../previews/pull-request-rows.service';
import { ShownPreviewsService } from '../previews/shown-previews.service';
import { StackPreviewSettingsService } from '../previews/stack-preview-settings.service';
import { StackPreviewsService } from '../previews/stack-previews.service';
import { InstanceWorkRepository } from '../repositories/instance-work.repository';

type StackPreviewsParts = [
  followed: never,
  applications: never,
  standing: never,
  work: InstanceWorkRepository,
  instances: never,
  states: never,
  queue: never,
  admission: never,
  access: never,
  people: ActingPersonService,
  builds: PreviewBuildsService,
  pullRequests: PreviewPullRequestsService,
  stacks: never,
  copies: PreviewCopiesService,
  comments: PreviewCommentsService,
  sleep: never,
  places: never,
  leaving: never,
];

/** The previews of pull requests as the module puts them together, over what a test hands in. */
export function wireStackPreviews(
  ...[
    followed,
    applications,
    standing,
    work,
    instances,
    states,
    queue,
    admission,
    access,
    people,
    builds,
    pullRequests,
    stacks,
    copies,
    comments,
    sleep,
    places,
    leaving,
  ]: StackPreviewsParts
): StackPreviewsService {
  const rows = new PullRequestRowsService(followed);
  const current = new CurrentStackService(stacks);
  return new StackPreviewsService(
    followed,
    standing,
    work,
    pullRequests,
    comments,
    current,
    rows,
    new OpenPullRequestsService(
      rows,
      states,
      access,
      people,
      pullRequests,
      sleep,
      places,
      new PullRequestInstancesService(
        followed,
        rows,
        current,
        new PullRequestBuildsService(applications, builds, pullRequests, rows),
        builds,
        copies,
        instances,
        admission,
      ),
    ),
    new ClosedPullRequestsService(rows, current, pullRequests, leaving, queue),
  );
}

type PreviewSettingsParts = [
  rows: never,
  followed: never,
  instances: never,
  applications: never,
  stacks: never,
  access: never,
  people: ActingPersonService,
  admission: never,
  places: PreviewPlaceService,
  workflows: never,
  pullRequests: PreviewPullRequestsService,
  previews: StackPreviewsService,
  copies: PreviewCopiesService,
  lastBackups: never,
  leaving: never,
];

/** The same for their settings. */
export function wirePreviewSettings(
  ...[
    rows,
    followed,
    instances,
    applications,
    stacks,
    access,
    people,
    admission,
    places,
    workflows,
    pullRequests,
    previews,
    copies,
    lastBackups,
    leaving,
  ]: PreviewSettingsParts
): StackPreviewSettingsService {
  const persons = new PreviewPersonService(access, people);
  const live = new LivePreviewsService(instances);
  const shown = new ShownPreviewsService(
    followed,
    applications,
    access,
    people,
    workflows,
    pullRequests,
    live,
  );
  return new StackPreviewSettingsService(
    rows,
    followed,
    instances,
    stacks,
    access,
    places,
    workflows,
    pullRequests,
    previews,
    copies,
    persons,
    live,
    shown,
    new AskedPreviewsService(
      rows,
      stacks,
      access,
      persons,
      admission,
      places,
      pullRequests,
      copies,
      lastBackups,
      shown,
      new AffectedPreviewsService(
        instances,
        followed,
        access,
        workflows,
        pullRequests,
        leaving,
        live,
      ),
    ),
  );
}
