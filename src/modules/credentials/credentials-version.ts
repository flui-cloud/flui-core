import { CloudProvider } from '../providers/enums/cloud-provider.enum';

let version = 0;

/**
 * Called wherever a credential is saved, rotated or removed. The credentials
 * status keeps a short cache per person, and a save elsewhere — in a module
 * that cannot depend on the status one — has to make it stale at once.
 */
export function markCredentialsChanged(): void {
  version += 1;
}

export function credentialsVersion(): number {
  return version;
}

const keyListeners = new Set<(provider: CloudProvider) => void>();

/** Calls back when the account key of a provider was saved or replaced. */
export function onProviderKeyChanged(
  listener: (provider: CloudProvider) => void,
): () => void {
  keyListeners.add(listener);
  return () => keyListeners.delete(listener);
}

export function markProviderKeyChanged(provider: CloudProvider): void {
  markCredentialsChanged();
  for (const listener of keyListeners) listener(provider);
}
