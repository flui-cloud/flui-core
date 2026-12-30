import { ApplicationEntity } from '../../applications/entities/application.entity';
import { CatalogImageSource } from '../interfaces/catalog-manifest.interface';

/**
 * The one place that turns a manifest's image into the string a node pulls.
 *
 * It has to be one place: whatever warms an image on a node and whatever runs
 * it must agree down to the character, or the cache is warm for a name nothing
 * asks for.
 */
export function buildImageRef(image: CatalogImageSource): string {
  if (image.source) {
    throw new Error('Build-from-git images are not supported in Iteration 1');
  }
  const registry = image.registry ?? 'docker.io';
  const repository = image.repository ?? '';
  const tag = image.tag ?? 'latest';
  if (!repository) {
    throw new Error('image.repository is required');
  }
  const prefix = registry === 'docker.io' ? '' : `${registry}/`;
  return `${prefix}${repository}:${tag}`;
}

/**
 * An install taken up again goes on with the image it began with: the catalog
 * may have moved to another one since, and its volume may already hold data.
 */
export function imageAlreadyChosen(
  application?: Pick<ApplicationEntity, 'imageRef' | 'sourceConfig'> | null,
): string | undefined {
  const source = application?.sourceConfig as
    | { imageRef?: string }
    | null
    | undefined;
  return application?.imageRef || source?.imageRef || undefined;
}
