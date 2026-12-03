import { createHash } from 'node:crypto';
import { CNPG_VERSION } from '../postgres-ha.constants';

/** The SHA-256 of the 1.30.2 release manifest: a manifest that differs is refused. */
export const CNPG_MANIFEST_SHA256 =
  'ea4cc355b394e10661d30c6b409cefb19029dd973bccb76b1ed8c789985bc68c';

const OPERATOR_IMAGE = `ghcr.io/cloudnative-pg/cloudnative-pg:${CNPG_VERSION}`;

/** The operator's image by the digest GHCR served on 3 December 2026; a tag can be moved, a digest cannot. */
export const CNPG_OPERATOR_IMAGE_DIGEST =
  'sha256:f96f6be3d81ec93819b443c665c575c609342fca840df90d4d87dae314a5b913';

/**
 * The release manifest with the operator's image fixed by digest, in its
 * container and in the variable it hands to every instance it starts, after
 * checking it is the manifest that digest was read for.
 */
export function pinnedCnpgManifest(
  manifest: string,
  expectedSha256 = CNPG_MANIFEST_SHA256,
): string {
  const sha = createHash('sha256').update(manifest).digest('hex');
  if (sha !== expectedSha256) {
    throw new Error(
      `The CloudNativePG manifest is not the one Flui checked (SHA-256 ${sha}): refusing to install it`,
    );
  }
  return manifest
    .split(OPERATOR_IMAGE)
    .join(`${OPERATOR_IMAGE}@${CNPG_OPERATOR_IMAGE_DIGEST}`);
}
