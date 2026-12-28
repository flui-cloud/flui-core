import { registryRepositoryFor } from './flui-registry.config';

/**
 * Starts the tag Flui puts on an image that must outlive its own. No build and
 * no Git tag gives an image a name that begins with two underscores.
 */
export const HELD_TAG_PREFIX = '__flui-keep-';

/** An image of one application that another needs as its own. */
export interface RegistryImageCopy {
  /** The application that has it. */
  from: string;
  /** The one that gets a copy, under the same digest. */
  to: string;
  digest: string;
  /** What the copy calls it; null for one known by its digest only. */
  tag: string | null;
}

/** Where a build of this application pushes, on the instance's own registry. */
export function fluiImageName(host: string, applicationId: string): string {
  return `${host}/${registryRepositoryFor(applicationId)}`;
}

/** Whether an image reference lives on the instance's own registry. */
export function isFluiImageRef(
  imageRef: string | null | undefined,
  host: string | null,
): boolean {
  return !!imageRef && !!host && imageRef.startsWith(`${host}/`);
}

/** Whether an image reference is this application's own, and no one else's. */
export function isOwnFluiImageRef(
  imageRef: string | null | undefined,
  host: string,
  applicationId: string,
): boolean {
  const name = fluiImageName(host, applicationId);
  return (
    !!imageRef &&
    (imageRef.startsWith(`${name}:`) || imageRef.startsWith(`${name}@`))
  );
}

/**
 * The repository secrets one application's build logs in with. Per
 * application, because one repository can hold several: slugs are lowercase
 * letters, digits and dashes, so this mapping cannot make two of them collide.
 */
export function registrySecretNames(slug: string): {
  username: string;
  password: string;
} {
  const suffix = slug.toUpperCase().replaceAll('-', '_');
  return {
    username: `FLUI_REGISTRY_USER_${suffix}`,
    password: `FLUI_REGISTRY_TOKEN_${suffix}`,
  };
}

/** The ones its preview builds log in with, which open only the images of its previews. */
export function previewSecretNames(slug: string): {
  username: string;
  password: string;
} {
  const suffix = slug.toUpperCase().replaceAll('-', '_');
  return {
    username: `FLUI_PREVIEW_USER_${suffix}`,
    password: `FLUI_PREVIEW_TOKEN_${suffix}`,
  };
}

/**
 * What an application's preview images go by where its id names its images: a
 * repository of its own, that the registry cleans up on its own count. Beside
 * the other and not under it, or emptying that one would take these away.
 */
export function previewImagesOf(applicationId: string): string {
  return `${applicationId}-previews`;
}

/**
 * And those of pull requests from forks, which are counted against a share of
 * their own: whoever writes them neither fills the registry nor pushes the
 * other previews out of it.
 */
export function forkImagesOf(applicationId: string): string {
  return `${applicationId}-forks`;
}

/** Which images of an application a reference is one of, on the instance's registry: its own, or those of its previews. */
export function fluiImagesOf(
  imageRef: string | null | undefined,
  host: string,
  applicationId: string,
): string | null {
  return (
    [
      applicationId,
      previewImagesOf(applicationId),
      forkImagesOf(applicationId),
    ].find((images) => isOwnFluiImageRef(imageRef, host, images)) ?? null
  );
}

/**
 * The registry an image of this application says it is on. Its releases may
 * still be on another one: the previews of an application moved here first.
 */
export function fluiHostOf(
  imageRef: string | null | undefined,
  applicationId: string,
): string | null {
  const host = imageRef?.slice(0, imageRef.indexOf('/'));
  return host && fluiImagesOf(imageRef, host, applicationId) ? host : null;
}
