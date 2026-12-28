import { repositoryOf } from '../../../common/utils/image-repository';
import {
  fluiImageName,
  isFluiImageRef,
  isOwnFluiImageRef,
} from '../../flui-registry/registry-image';
import { ServerArchitecture } from '../../providers/core/catalogue/server-architecture';
import { isPlatformOwned } from '../constants/app-provenance';
import { AppRevisionEntity } from '../entities/app-revision.entity';
import { ApplicationEntity } from '../entities/application.entity';
import { ApplicationCategory } from '../enums/application-category.enum';
import { ApplicationSourceType } from '../enums/application-source-type.enum';
import { ApplicationStatus } from '../enums/application-status.enum';
import { GitBuildSourceConfig } from '../interfaces/source-config.interface';
import { isLeaving } from '../services/release-gate.core';
import { BuildValues } from './build-values.core';
import { InspectedImage } from './image-inspection.service';
import {
  ReleaseCandidate,
  candidateRefusals,
  othersToRelease,
} from './release-candidate.core';

export interface PromotionRefusal {
  code: string;
  message: string;
}

export interface PromotionSides {
  source: ApplicationEntity;
  target: ApplicationEntity;
  /** Whether the caller may release the source, and so have its image. */
  mayTake: boolean;
  /** The version that would go over; null when there is none like that. */
  revision: Pick<
    AppRevisionEntity,
    'revisionNumber' | 'imageRef' | 'status'
  > | null;
  /** The number that was asked for, when one was. */
  asked?: number;
  digest: string | null;
  /** `owner/name` of the repository each is built from. */
  sourceRepository: string | null;
  targetRepository: string | null;
  /** Where the source listened in that version. */
  sourcePort: number | null;
  /** When the source is in a temporary instance. */
  candidate: ReleaseCandidate | null;
}

export interface PromotionFacts {
  buildValues: BuildValues;
  image: InspectedImage;
  /** Of the servers the destination can run on; null when they could not be asked. */
  servers: (ServerArchitecture | null)[] | null;
}

const refusal = (code: string, message: string): PromotionRefusal => ({
  code,
  message,
});

const builtFromRepository = (app: ApplicationEntity): boolean =>
  app.sourceType === ApplicationSourceType.GIT_BUILD;

const partOf = (app: ApplicationEntity): string =>
  (app.sourceConfig as GitBuildSourceConfig | undefined)?.subPath ?? '';

/** Why the two applications, or this version, cannot be part of a promotion. Asks nobody. */
export function refusalsOf(sides: PromotionSides): PromotionRefusal[] {
  const { source, target } = sides;
  if (!sides.mayTake) {
    return [
      refusal(
        'SOURCE_NOT_ALLOWED',
        `You can see ${source.name} but not release it, and its image holds its code. Ask someone who can release both applications to promote it.`,
      ),
    ];
  }
  if (source.id === target.id) {
    return [
      refusal(
        'SAME_APPLICATION',
        `${source.name} is both where the version comes from and where it would go. To go back to an earlier version of it, roll it back.`,
      ),
    ];
  }
  const kinds = [
    ...[source, target].map(notPromotable),
    intoInstance(sides),
  ].filter(Boolean);
  if (kinds.length) return kinds;
  return [
    ...(sides.candidate
      ? candidateRefusals(sides.candidate, source.name, target.name)
      : []),
    versionRefusal(sides),
    ...compatibility(sides),
  ].filter(Boolean);
}

function notPromotable(app: ApplicationEntity): PromotionRefusal | null {
  const { name } = app;
  if (isLeaving(app.status)) {
    return refusal(
      'APP_BEING_DELETED',
      `${name} is being deleted, so nothing can be promoted from it or to it.`,
    );
  }
  if (
    isPlatformOwned(app) ||
    app.systemProtected ||
    app.category === ApplicationCategory.SYSTEM
  ) {
    return refusal(
      'PART_OF_FLUI',
      `${name} is part of Flui itself and changes version with Flui, so nothing can be promoted from it or to it.`,
    );
  }
  if (
    app.metadata?.catalogInstallId ||
    app.labels?.['flui.cloud/catalog-app'] ||
    app.labels?.['flui.cloud/catalog-install']
  ) {
    return refusal(
      'FROM_CATALOG',
      `${name} was installed from the catalog, which decides its version, so nothing can be promoted from it or to it.`,
    );
  }
  if (
    !builtFromRepository(app) &&
    app.sourceType !== ApplicationSourceType.DOCKER_IMAGE
  ) {
    return refusal(
      'NOT_ONE_IMAGE',
      `${name} is not released as one image, so nothing can be promoted from it or to it.`,
    );
  }
  return null;
}

/** A version is released from an instance, never into one: what it runs is asked of the instance. */
function intoInstance({
  source,
  target,
  candidate,
}: PromotionSides): PromotionRefusal | null {
  if (target.stackInstanceId) {
    return refusal(
      'TEMPORARY_INSTANCE',
      `${target.name} is part of a temporary instance. A version can be released from one, not on one: change the versions of the instance instead.`,
    );
  }
  if (!source.stackInstanceId || candidate) return null;
  return refusal(
    'INSTANCE_NOT_READY',
    `The temporary instance ${source.name} was part of is gone, so nothing can be released from it.`,
  );
}

function versionRefusal({
  source,
  revision,
  asked,
  digest,
}: PromotionSides): PromotionRefusal | null {
  if (!revision?.imageRef) {
    return refusal(
      'NO_SUCH_VERSION',
      asked
        ? `${source.name} has no version ${asked} with an image.`
        : `${source.name} has no version in use to promote yet.`,
    );
  }
  if (digest) return null;
  return refusal(
    'DIGEST_UNKNOWN',
    `Which exact image version ${revision.revisionNumber} of ${source.name} ran is not known, so the same one cannot be promoted. Release ${source.name} again and promote that version.`,
  );
}

function compatibility(sides: PromotionSides): PromotionRefusal[] {
  const { source, target, sourceRepository, targetRepository } = sides;
  const found: PromotionRefusal[] = [];
  if (builtFromRepository(target)) {
    if (!builtFromRepository(source)) {
      found.push(
        refusal(
          'DIFFERENT_ORIGIN',
          `${target.name} is built from a repository and ${source.name} runs a ready-made image, so it is not a version of the same code.`,
        ),
      );
    } else if (!sourceRepository || !targetRepository) {
      found.push(
        refusal(
          'REPOSITORY_UNKNOWN',
          `The repository of ${sourceRepository ? target.name : source.name} is not connected any more, so Flui cannot tell whether both are built from the same code.`,
        ),
      );
    } else if (
      sourceRepository.toLowerCase() !== targetRepository.toLowerCase()
    ) {
      found.push(
        refusal(
          'DIFFERENT_REPOSITORY',
          `${source.name} is built from ${sourceRepository} and ${target.name} from ${targetRepository}, so it is not a version of the same code.`,
        ),
      );
    } else if (partOf(source).toLowerCase() !== partOf(target).toLowerCase()) {
      found.push(wrongPart(sides, partOf(source), partOf(target)));
    }
  } else if (builtFromRepository(source)) {
    const other = otherPartOfRepository(sides);
    if (other !== null) found.push(wrongPart(sides, partOf(source), other));
  }
  const place = placeRefusal(sides);
  if (place) found.push(place);
  const { sourcePort } = sides;
  if (sourcePort && target.port && sourcePort !== target.port) {
    found.push(
      refusal(
        'DIFFERENT_PORT',
        `That version of ${source.name} listens on port ${sourcePort} and ${target.name} expects port ${target.port}. Set the port of ${target.name} to ${sourcePort} first, if that is what the image listens on.`,
      ),
    );
  }
  return found;
}

function wrongPart(
  { source, target, sourceRepository }: PromotionSides,
  from: string,
  to: string,
): PromotionRefusal {
  const part = (path: string) => (path ? `"${path}"` : 'the whole repository');
  return refusal(
    'DIFFERENT_COMPONENT',
    `${source.name} is ${part(from)} of ${sourceRepository ?? 'its repository'} and ${target.name} is ${part(to)}: they are different components.`,
  );
}

/** What a ready-made image running now says it is, when it is another part of the same repository. */
function otherPartOfRepository({
  source,
  target,
  sourceRepository,
}: PromotionSides): string | null {
  if (!sourceRepository || !target.imageRef) return null;
  const root = `ghcr.io/${sourceRepository.toLowerCase()}`;
  const running = repositoryOf(target.imageRef).toLowerCase();
  if (running !== root && !running.startsWith(`${root}/`)) return null;
  const part = running.slice(root.length + 1);
  return part === partOf(source).toLowerCase() ? null : part;
}

function placeRefusal({
  source,
  target,
  revision,
}: PromotionSides): PromotionRefusal | null {
  const host = source.imageRegistryHost;
  if (!host || !isFluiImageRef(revision?.imageRef, host)) return null;
  if (!isOwnFluiImageRef(revision.imageRef, host, source.id)) {
    return refusal(
      'IMAGE_NOT_ITS_OWN',
      `The image of that version does not belong to ${source.name}, so it cannot be promoted from there.`,
    );
  }
  if (target.imageRegistryHost === host) return null;
  return refusal(
    'DIFFERENT_REGISTRY',
    builtFromRepository(target)
      ? `${source.name} keeps its images in the registry of this installation and ${target.name} on GitHub, so ${target.name} could not download this one.`
      : `${source.name} keeps its images in the registry of this installation, which an application made from a ready-made image cannot download from. Create ${target.name} from the repository to promote to it.`,
  );
}

/** Why it cannot go ahead, once the image, the workflow and the servers were looked at. */
export function refusalsAfterLooking(
  { source, target, revision }: PromotionSides,
  { image, buildValues, servers }: PromotionFacts,
): PromotionRefusal[] {
  const found: PromotionRefusal[] = [];
  const version = `version ${revision.revisionNumber} of ${source.name}`;
  if (image.state === 'gone') {
    found.push(
      refusal(
        'IMAGE_GONE',
        `The image of ${version} is no longer in its registry, so it cannot be promoted.`,
      ),
    );
  }
  if (image.state === 'denied') {
    found.push(
      refusal(
        'IMAGE_NOT_READABLE',
        builtFromRepository(target)
          ? `${target.name} could not download this image: its registry does not let the GitHub account of whoever owns ${target.name} read it. Give that account access to the package, or have its owner connect one that has it.`
          : `${target.name} could not download this image: it is private, and an application made from a ready-made image downloads public ones only.`,
      ),
    );
  }
  if (image.state === 'no-answer') {
    found.push(
      refusal(
        'IMAGE_NOT_CHECKED',
        `The registry did not say whether the image of ${version} is still there. Try again in a moment.`,
      ),
    );
  }
  if (buildValues.state === 'present') {
    found.push(
      refusal(
        'BUILD_VALUES',
        `The image was built with values of ${source.name} inside it (${buildValues.names.join(', ')}), and they would follow it to ${target.name}. Have the application read them when it starts, or build ${target.name} on its own.`,
      ),
    );
  }
  if (runsOnNone(image, servers)) {
    found.push(
      refusal(
        'DIFFERENT_ARCHITECTURE',
        `The image runs on ${wordsOf(image)} servers, and ${target.name} has none of them to run on.`,
      ),
    );
  }
  return found;
}

/** The one thing a person may accept without Flui knowing it. */
export function confirmationOf(
  { source, target }: PromotionSides,
  { buildValues }: PromotionFacts,
): PromotionRefusal | null {
  if (buildValues.state !== 'unknown') return null;
  return refusal(
    'BUILD_VALUES_UNKNOWN',
    `Flui does not know whether this image was built with values of ${source.name} inside it, such as addresses or keys: ${buildValues.reason}. If it was, they would follow it to ${target.name}. Confirm only if you know it was not.`,
  );
}

const RELEASING: readonly ApplicationStatus[] = [
  ApplicationStatus.PROVISIONING,
  ApplicationStatus.UPDATING,
  ApplicationStatus.ROLLING_BACK,
];

export const PROMOTION_WARNING_CODES = [
  'OTHERS_NOT_RELEASED',
  'RELEASE_IN_PROGRESS',
  'SAME_IMAGE',
  'VARIABLES_MISSING',
  'REPLACED_ON_PUSH',
  'FAILED_THERE',
  'PORT_UNKNOWN',
  'DOWNLOAD_NOT_CHECKED',
  'OTHER_IMAGE_NAME',
  'SERVERS_NOT_COMPARED',
  'SOME_SERVERS_CANNOT',
] as const;
export type PromotionWarningCode = (typeof PROMOTION_WARNING_CODES)[number];

export interface PromotionWarning {
  code: PromotionWarningCode;
  message: string;
}

export function warningsOf(
  { source, target, revision, digest, sourcePort, candidate }: PromotionSides,
  { image, servers }: PromotionFacts,
  now: { digest: string | null; missingVariables: string[] },
): PromotionWarning[] {
  const found: PromotionWarning[] = [];
  const say = (when: unknown, code: PromotionWarningCode, message: string) =>
    when && found.push({ code, message });
  const others = candidate && othersToRelease(candidate, target.name);
  say(others, 'OTHERS_NOT_RELEASED', others);
  say(
    RELEASING.includes(target.status),
    'RELEASE_IN_PROGRESS',
    `A release of ${target.name} is in progress: this one would take its place.`,
  );
  say(
    now.digest === digest,
    'SAME_IMAGE',
    `${target.name} already runs this exact image: it would be released again.`,
  );
  say(
    now.missingVariables.length,
    'VARIABLES_MISSING',
    `${source.name} has variables that ${target.name} does not: ${now.missingVariables.join(', ')}. They are not copied.`,
  );
  say(
    builtFromRepository(target) && target.deployOnPush,
    'REPLACED_ON_PUSH',
    `${target.name} releases every push to its branch, so the next one replaces this version.`,
  );
  say(
    revision.status === ApplicationStatus.FAILED,
    'FAILED_THERE',
    `Version ${revision.revisionNumber} of ${source.name} did not start correctly there.`,
  );
  say(
    !sourcePort || !target.port,
    'PORT_UNKNOWN',
    `Flui does not know the port of both applications, so it could not compare them.`,
  );
  say(
    image.state === 'not-asked',
    'DOWNLOAD_NOT_CHECKED',
    `Flui did not ask ${image.state === 'not-asked' ? image.registry : ''} whether ${target.name} can download this image.`,
  );
  const running = target.imageRef && repositoryOf(target.imageRef);
  say(
    !builtFromRepository(target) &&
      running &&
      !isFluiImageRef(revision.imageRef, source.imageRegistryHost) &&
      running !== repositoryOf(revision.imageRef),
    'OTHER_IMAGE_NAME',
    `${target.name} runs ${running} now, and this image is ${repositoryOf(revision.imageRef)}.`,
  );
  if (runsOnNone(image, servers)) return found;
  if (!servers || image.state !== 'found' || !image.architectures.length) {
    say(
      true,
      'SERVERS_NOT_COMPARED',
      `Flui could not compare what the image runs on with the servers of ${target.name}.`,
    );
  } else {
    say(
      servers.some((s) => s && !image.architectures.includes(s)),
      'SOME_SERVERS_CANNOT',
      `Some servers of ${target.name} cannot run this image, which is made for ${wordsOf(image)}.`,
    );
  }
  return found;
}

function runsOnNone(
  image: InspectedImage,
  servers: PromotionFacts['servers'],
): boolean {
  return (
    image.state === 'found' &&
    image.architectures.length > 0 &&
    !!servers?.length &&
    servers.every((s) => s && !image.architectures.includes(s))
  );
}

function wordsOf(image: InspectedImage): string {
  if (image.state !== 'found') return '';
  return image.architectures
    .map((a) => (a === 'arm' ? 'Arm' : 'x86'))
    .join(' and ');
}

const TAG = /:([\w.-]{1,128})$/;

/** The tag a reference carries, or null when it goes by its content only. */
export function tagIn(imageRef: string): string | null {
  const name = imageRef.split('@')[0];
  return TAG.exec(name.slice(name.lastIndexOf('/')))?.[1] ?? null;
}

/** Another name for an image whose own is taken by something else in the destination's repository. */
export function promotedTag(digest: string): string {
  return `promoted-${digest.replace(/^sha256:/, '').slice(0, 12)}`;
}

export function copiedRef(host: string, targetId: string, tag: string): string {
  return `${fluiImageName(host, targetId)}:${tag}`;
}
