/**
 * Room for an install, as a signed-in demo guest meets it: their own space's
 * quota, not the free capacity of the machines under it.
 */
export interface SandboxSpaceQuota {
  cpu: { hard: string; used: string | null };
  memory: { hard: string; used: string | null };
}

const asObject = (body: unknown): Record<string, unknown> | null =>
  body && typeof body === 'object' && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : null;

export const cpuMillis = (value: string | null | undefined): number => {
  if (!value) return 0;
  if (value.endsWith('m')) return Number.parseInt(value, 10) || 0;
  return Math.round((Number.parseFloat(value) || 0) * 1000);
};

const MEMORY_UNITS: Record<string, number> = {
  Ki: 1 / 1024,
  Mi: 1,
  Gi: 1024,
  Ti: 1024 * 1024,
  K: 1000 / 1048576,
  M: 1_000_000 / 1048576,
  G: 1_000_000_000 / 1048576,
};

/** Mebibytes; a figure with no unit is bytes, as Kubernetes counts it. */
export const memoryMi = (value: string | null | undefined): number => {
  if (!value) return 0;
  const m = /^(\d+(?:\.\d+)?)([KMGT]i?)?$/.exec(value.trim());
  if (!m) return 0;
  const n = Number.parseFloat(m[1]);
  return Math.round(m[2] ? n * (MEMORY_UNITS[m[2]] ?? 0) : n / 1048576);
};

/**
 * Whether what a signed-in guest is about to install fits, answered from their
 * own space's quota: that is the limit they meet, and the size and load of the
 * machines under it are the installation's, not theirs to read.
 */
export function spaceAvailability(
  body: unknown,
  space: SandboxSpaceQuota | null,
): unknown {
  const answer = asObject(body);
  if (!answer || !space) return body;
  const required = asObject(answer.required) ?? {};
  const needCpu = cpuMillis(required.cpu as string | undefined);
  const needMem = memoryMi(required.memory as string | undefined);
  const hardCpu = cpuMillis(space.cpu.hard);
  const hardMem = memoryMi(space.memory.hard);
  const usedCpu = cpuMillis(space.cpu.used);
  const usedMem = memoryMi(space.memory.used);
  const freeCpu = Math.max(0, hardCpu - usedCpu);
  const freeMem = Math.max(0, hardMem - usedMem);
  const fits = needCpu <= freeCpu && needMem <= freeMem;
  return {
    ...answer,
    canDeploy: fits,
    reason: fits ? null : 'insufficient_resources',
    reasonMessage: fits
      ? null
      : `Your space has ${freeCpu}m of CPU and ${freeMem}Mi of memory left, of ${hardCpu}m and ${hardMem}Mi. Remove an application or make one smaller to make room.`,
    total: { cpu: `${hardCpu}m`, memory: `${hardMem}Mi` },
    used: { cpu: `${usedCpu}m`, memory: `${usedMem}Mi` },
    available: { cpu: `${freeCpu}m`, memory: `${freeMem}Mi` },
    autoscalingEnabled: false,
    placement: null,
  };
}
