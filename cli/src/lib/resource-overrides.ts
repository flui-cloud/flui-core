import {
  CPU_PATTERN,
  MEMORY_PATTERN,
} from 'src/modules/catalog/dto/resource-overrides.dto';

export interface ResourceOverridesInput {
  cpu?: { request?: string; limit?: string };
  memory?: { request?: string; limit?: string };
}

export interface ResourceFlags {
  'memory-request'?: string;
  'memory-limit'?: string;
  'cpu-request'?: string;
  'cpu-limit'?: string;
}

function checked(
  flag: keyof ResourceFlags,
  value: string | undefined,
): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  const isMemory = flag.startsWith('memory');
  const pattern = isMemory ? MEMORY_PATTERN : CPU_PATTERN;
  if (!pattern.test(trimmed)) {
    const example = isMemory ? '512Mi or 1Gi' : '250m or 1';
    throw new Error(
      `--${flag} "${value}" is not a size Flui reads: write it like ${example}.`,
    );
  }
  return trimmed;
}

/**
 * The resource flags of `flui catalog install`, as the install request's
 * resourceOverrides, checked against the patterns the API enforces. Nothing
 * given sends nothing, so the manifest sizes apply.
 */
export function parseResourceOverrides(
  flags: ResourceFlags,
): ResourceOverridesInput | undefined {
  const memory = requestAndLimit(
    'memory',
    checked('memory-request', flags['memory-request']),
    checked('memory-limit', flags['memory-limit']),
  );
  const cpu = requestAndLimit(
    'cpu',
    checked('cpu-request', flags['cpu-request']),
    checked('cpu-limit', flags['cpu-limit']),
  );
  if (!memory && !cpu) return undefined;
  return { ...(memory && { memory }), ...(cpu && { cpu }) };
}

const MEMORY_UNITS: Record<string, number> = {
  '': 1,
  K: 1e3,
  M: 1e6,
  G: 1e9,
  T: 1e12,
  Ki: 2 ** 10,
  Mi: 2 ** 20,
  Gi: 2 ** 30,
  Ti: 2 ** 40,
};

function quantity(kind: 'memory' | 'cpu', value: string): number {
  if (kind === 'cpu') {
    return value.endsWith('m')
      ? Number.parseFloat(value) / 1000
      : Number.parseFloat(value);
  }
  const unit = /[KMGT]i?$/.exec(value)?.[0] ?? '';
  return Number.parseFloat(value) * MEMORY_UNITS[unit];
}

function requestAndLimit(
  kind: 'memory' | 'cpu',
  request: string | undefined,
  limit: string | undefined,
): { request?: string; limit?: string } | undefined {
  if (request === undefined && limit === undefined) return undefined;
  if (
    request !== undefined &&
    limit !== undefined &&
    quantity(kind, request) > quantity(kind, limit)
  ) {
    throw new Error(
      `--${kind}-request ${request} is more than --${kind}-limit ${limit}: the app cannot set aside more than it may use.`,
    );
  }
  return { ...(request && { request }), ...(limit && { limit }) };
}

const CAPACITY_REFUSAL = 'Not enough capacity on the cluster to install ';

/**
 * The API's capacity refusal, with the flags that get past it: lower sizes when
 * the app takes them, and --force, since the check counts memory limits rather
 * than what the app sets aside.
 */
export function withCapacityFlagsHint(
  message: string,
  resizable: boolean,
): string {
  if (!message.startsWith(CAPACITY_REFUSAL)) return message;
  const smaller = resizable
    ? ' To install it smaller, pass lower sizes, for example --memory-limit 1Gi --memory-request 256Mi --cpu-request 100m.'
    : '';
  return `${message}${smaller} To install it anyway, pass --force: the app may then be stopped for memory at its peak.`;
}

export function isCapacityRefusal(message: string): boolean {
  return message.startsWith(CAPACITY_REFUSAL);
}
