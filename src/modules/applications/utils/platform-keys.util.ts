import {
  CLONE_DATA_LABEL,
  DATA_JOB_LABEL,
} from '../../infrastructure/egress/egress-policy.core';
import { POOLER_OF_LABEL } from './db-pooler.core';

type Keyed = Record<string, unknown>;

/** Label keys the platform reads to find and own an application's objects. */
export const isPlatformLabel = (key: string): boolean =>
  /^(app$|app\.kubernetes\.io\/|flui-|flui\.cloud\/|pod-security\.kubernetes\.io\/)/.test(
    key,
  );

/** Network rules and removals go by these: they belong to pods Flui makes beside an application. */
const NEVER_OF_AN_APPLICATION = new Set([
  CLONE_DATA_LABEL,
  DATA_JOB_LABEL,
  POOLER_OF_LABEL,
]);

/** What is stored on an application, without the labels none may carry, whoever wrote them. */
export const labelsToWrite = (
  stored: Record<string, string> | null | undefined,
): Record<string, string> =>
  only(stored ?? {}, (key) => !NEVER_OF_AN_APPLICATION.has(key));

const CATALOG_LINKS = new Set([
  'catalogInstallId',
  'catalogDefinitionId',
  'catalogVersion',
  'composedComponent',
]);

/** Metadata that ties an application to its install, or records what a deploy decided. */
export const isPlatformMetadata = (key: string): boolean =>
  CATALOG_LINKS.has(key) || key.startsWith('flui.');

function only<T extends Keyed>(values: T, keep: (key: string) => boolean): T {
  return Object.fromEntries(
    Object.entries(values).filter(([key]) => keep(key)),
  ) as T;
}

/**
 * What a caller sends for a new application, without the keys only Flui
 * writes. The catalog creates applications without passing through here.
 */
export function dropPlatformKeys(dto: {
  labels?: Record<string, string>;
  metadata?: Keyed;
}): void {
  if (dto.labels) dto.labels = only(dto.labels, (k) => !isPlatformLabel(k));
  if (dto.metadata) {
    dto.metadata = only(dto.metadata, (k) => !isPlatformMetadata(k));
  }
}

/** A caller replaces its own labels; the platform's stay as they are stored. */
export function keepPlatformLabels(
  stored: Record<string, string> | null | undefined,
  incoming: Record<string, string>,
): Record<string, string> {
  return {
    ...only(incoming, (k) => !isPlatformLabel(k)),
    ...only(stored ?? {}, isPlatformLabel),
  };
}

export function keepPlatformMetadata<T extends Keyed>(
  stored: T | null | undefined,
  incoming: T,
): T {
  return {
    ...only(incoming, (k) => !isPlatformMetadata(k)),
    ...only(stored ?? ({} as T), isPlatformMetadata),
  };
}
