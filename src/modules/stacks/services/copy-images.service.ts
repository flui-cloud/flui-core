import { Injectable } from '@nestjs/common';
import type { ApplicationEntity } from '../../applications/entities/application.entity';
import {
  ImageInspectionService,
  InspectedImage,
} from '../../applications/promotion/image-inspection.service';
import { ApplicationSourceType } from '../../applications/enums/application-source-type.enum';
import {
  fluiHostOf,
  fluiImagesOf,
  isFluiImageRef,
} from '../../flui-registry/registry-image';
import { ClustersService } from '../../infrastructure/clusters/clusters.service';
import type { ServerArchitecture } from '../../providers/core/catalogue/server-architecture';
import {
  NeededImage,
  imageRefusal,
  imagesOf,
  isExact,
  manifestOf,
} from '../core/copy-images.core';
import type { CopyRemap, PlannedComponent } from '../core/copy-remap.core';
import type { CopyRefusal, StackSnapshot } from '../core/stack-snapshot.core';
import { StackCopyReader } from './stack-copy-reader.service';
import { type CopyNote, noteOf } from '../core/copy-notes.core';

type Planned = Pick<PlannedComponent, 'source' | 'version'>;

export interface CopyToCheck {
  components: Planned[];
  destination: Pick<CopyRemap['destination'], 'clusterId'>;
}

const THERE = 'the other cluster';

const NOT_YOURS =
  'The image is private, and the copy, which would be yours, could not download it with the GitHub account you connected to Flui. Connect one that can read it, then try again.';

/**
 * Whether a copy that goes to another cluster can download and run its images
 * there, with the access of whoever asks for it. Next to the original they are
 * known to run, so only what another person would download with an account of
 * their own is asked there. What cannot be made sure of is refused.
 */
@Injectable()
export class CopyImagesService {
  constructor(
    private readonly images: ImageInspectionService,
    private readonly clusters: ClustersService,
    private readonly reader: StackCopyReader,
  ) {}

  async check(
    snapshot: Pick<StackSnapshot, 'source'>,
    { components, destination }: CopyToCheck,
    requestedBy: string | null,
    /** The copy is of whoever asks for it on the same cluster too. */
    changesHands = false,
  ): Promise<{ refused: CopyRefusal[]; noted: CopyNote[] }> {
    const { clusterId, name } = snapshot.source;
    if (destination.clusterId === clusterId) {
      return {
        refused: changesHands ? await this.denied(components, requestedBy) : [],
        noted: [],
      };
    }
    const [here, there] = await Promise.all([
      this.clusters.liveNodeFacts(clusterId),
      this.clusters.liveNodeFacts(destination.clusterId),
    ]);
    const kinds = there && [
      ...new Set(
        [...there.values()]
          .filter((n) => n.takesNewApps)
          .map((n) => n.architecture),
      ),
    ];
    const servers = kinds?.filter((k): k is ServerArchitecture => !!k) ?? [];
    if (!kinds?.length || servers.length < kinds.length) {
      return {
        refused: [
          {
            component: name,
            field: 'cluster',
            reason:
              kinds?.length === 0
                ? 'No server of the other cluster takes new applications now, so nothing can be copied there.'
                : 'Flui could not tell which kind of servers the other cluster has, so it cannot make sure that the images run there. Try again when it answers.',
          },
        ],
        noted: [],
      };
    }
    const original = [...(here?.values() ?? [])];
    const sameKind =
      servers.length === 1 &&
      original.length > 0 &&
      original.every((n) => n.architecture === servers[0]);

    const asked = await Promise.all(
      components.flatMap((component) =>
        imagesOf(component).map(async (image) => ({
          component: component.source.label,
          image,
          found: await this.inspect(component, image, requestedBy),
        })),
      ),
    );
    return {
      refused: asked.flatMap(({ component, image: { ref }, found }) => {
        const reason = imageRefusal(found, {
          ref,
          cluster: THERE,
          servers,
          sameKind,
        });
        return reason ? [{ component, field: 'image', reason }] : [];
      }),
      noted: eachOnce(
        asked.flatMap(({ component, image, found }) => [
          ...(isExact(image)
            ? []
            : [
                noteOf(
                  'image_by_name',
                  `Flui knows an image of "${component}" only by its name, ${image.ref}. The other cluster downloads what that name means then, which may be another version than the original runs.`,
                ),
              ]),
          ...(found.state === 'not-asked'
            ? [
                noteOf(
                  'image_must_be_public',
                  `Flui does not ask ${found.registry} about its images. The other cluster downloads that of "${component}" without an account, so make sure it is public.`,
                ),
              ]
            : []),
          ...(found.state === 'found' && !found.architectures.length
            ? [
                noteOf(
                  'image_servers_unknown',
                  `The image ${image.ref} of "${component}" does not say which servers it runs on. Both clusters have the same kind, so it should run there too.`,
                ),
              ]
            : []),
        ]),
      ),
    };
  }

  /** Of the images downloaded so far with the account of somebody else. */
  private async denied(
    components: Planned[],
    requestedBy: string | null,
  ): Promise<CopyRefusal[]> {
    const apps = await this.reader.applications(
      components.map((c) => c.source.applicationId),
    );
    const taken = components.filter(({ source }) => {
      const app = apps.find((a) => a.id === source.applicationId);
      return (
        app?.sourceType === ApplicationSourceType.GIT_BUILD &&
        (app.userId ?? null) !== requestedBy
      );
    });
    const reasons = await Promise.all(
      taken.flatMap((component) =>
        imagesOf(component)
          .filter(({ ref }) => !registryOf(component, ref))
          .map(async (image) => {
            const found = await this.inspect(component, image, requestedBy);
            const reason =
              found.state === 'denied'
                ? NOT_YOURS
                : imageRefusal(found, {
                    ref: image.ref,
                    cluster: 'the cluster',
                    servers: [],
                    sameKind: true,
                  });
            return { component: component.source.label, reason };
          }),
      ),
    );
    return reasons.flatMap(({ component, reason }) =>
      reason ? [{ component, field: 'image', reason }] : [],
    );
  }

  /** With what the copy will download it with: a copy elsewhere belongs to whoever asks for it. */
  private inspect(
    component: Planned,
    needed: NeededImage,
    requestedBy: string | null,
  ): Promise<InspectedImage> {
    const { applicationId, configuration } = component.source;
    const manifest = manifestOf(needed);
    const host = registryOf(component, needed.ref);
    if (host) {
      return this.images.onFluiRegistry(
        fluiImagesOf(needed.ref, host, applicationId) ?? applicationId,
        manifest,
      );
    }
    const { sourceType } = configuration as Pick<
      ApplicationEntity,
      'sourceType'
    >;
    return this.images.asPulledBy(
      { sourceType, userId: requestedBy ?? undefined },
      needed.ref,
      manifest,
    );
  }
}

/** The registry of Flui, when the image is there. */
function registryOf({ source }: Planned, ref: string): string | null {
  const { registryHost } = source.image;
  return isFluiImageRef(ref, registryHost)
    ? registryHost
    : fluiHostOf(ref, source.applicationId);
}

/** Two images of one component may have the same thing to say. */
const eachOnce = (noted: CopyNote[]): CopyNote[] => [
  ...new Map(noted.map((note) => [note.message, note])).values(),
];
