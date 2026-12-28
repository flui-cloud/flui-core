/** What each body adds to the sentence a person reads, and how far "always" goes. Bodies arrive unchecked. */

const numberIn = (body: unknown, field: string): number | undefined => {
  const value = (body as Record<string, unknown> | null | undefined)?.[field];
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
};

export function replicasClause(body: unknown): string | undefined {
  const replicas = numberIn(body, 'replicas');
  if (replicas === undefined) return undefined;
  return replicas === 0 ? 'to 0, which stops it' : `to ${replicas}`;
}

/** Stopping is not a small number of copies, so a yes to zero never becomes a standing one. */
export function replicasLimits(
  body: unknown,
): Record<string, number> | undefined {
  const replicas = numberIn(body, 'replicas');
  return replicas ? { copies: replicas } : undefined;
}

export function autoscalingClause(body: unknown): string | undefined {
  const enabled = (body as { enabled?: unknown } | null | undefined)?.enabled;
  if (enabled === false) return 'off';
  const min = numberIn(body, 'min');
  const max = numberIn(body, 'max');
  if (min !== undefined && max !== undefined) {
    return `on, between ${min} and ${max} copies`;
  }
  if (max !== undefined) return `on, up to ${max} copies`;
  return enabled === true ? 'on, in the range it already has' : undefined;
}

export function autoscalingLimits(
  body: unknown,
): Record<string, number> | undefined {
  if ((body as { enabled?: unknown } | null | undefined)?.enabled !== true) {
    return undefined;
  }
  const min = numberIn(body, 'min');
  const max = numberIn(body, 'max');
  return min && max ? { 'copies at rest': min, 'most copies': max } : undefined;
}

const BUILD_ID = /^[0-9a-f-]{36}$/i;

export function rollbackClause(body: unknown): string | undefined {
  const revision = numberIn(body, 'revisionNumber');
  if (revision !== undefined) return `now to version ${revision}`;
  const build = (body as { buildId?: unknown } | null | undefined)?.buildId;
  return typeof build === 'string' && BUILD_ID.test(build)
    ? `now to the version of build ${build.slice(0, 8)}`
    : undefined;
}

const QUANTITY = /^\d{1,12}(\.\d{1,3})?(m|[kKMGT]i?)?$/;

/** The values the change writes, as the caller names them. */
export function resourcesClause(body: unknown): string | undefined {
  const amount = (group: string, name: string): string | undefined => {
    const values = (body as Record<string, unknown> | null | undefined)?.[
      group
    ] as Record<string, unknown> | null | undefined;
    const value = values?.[name];
    return typeof value === 'string' && QUANTITY.test(value)
      ? value
      : undefined;
  };
  const parts = [
    ['at most', amount('limits', 'memory'), 'of memory'],
    ['at most', amount('limits', 'cpu'), 'CPU'],
    ['kept for it', amount('requests', 'memory'), 'of memory'],
    ['kept for it', amount('requests', 'cpu'), 'CPU'],
  ]
    .filter(([, value]) => value)
    .map(([how, value, what]) =>
      how === 'at most'
        ? `at most ${value} ${what}`
        : `${value} ${what} kept for it`,
    );
  return parts.length ? parts.join(', ') : undefined;
}
