/**
 * The sandbox settings an owner changes while the installation runs: whether
 * new guests may deploy, which cluster they deploy to, how many areas may be
 * held at once, and where trial requests come from. Kept in the database and copied here, so every
 * reader of the sandbox configuration sees the stored value without a restart.
 * An absent value means the environment's.
 */
export interface SandboxOverrides {
  acceptingClaims?: boolean;
  clusterId?: string;
  maxSlots?: number;
  trialRequestUrl?: string;
  trialRequestTokenHash?: string;
}

let current: SandboxOverrides = {};

export function sandboxOverrides(): SandboxOverrides {
  return current;
}

export function applySandboxOverrides(next: SandboxOverrides): void {
  current = { ...next };
}
