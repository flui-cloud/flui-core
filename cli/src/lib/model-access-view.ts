import type {
  ClusterModels,
  ModelAccess,
  ModelConnection,
  ModelSource,
  ModelUse,
} from './model-access-client';

const number = (n: number): string => n.toLocaleString('en-US');

export function limitsText(access: ModelAccess): string {
  const limits = [
    access.tokensPerMonth !== null &&
      `${number(access.tokensPerMonth)} tokens a month`,
    access.requestsPerMinute !== null &&
      `${number(access.requestsPerMinute)} requests a minute`,
  ].filter(Boolean);
  return limits.length ? `up to ${limits.join(', ')}` : 'no limit';
}

/** Counted in the time of the gateway, so the day it starts again is too. */
export function monthText(access: ModelAccess): string | null {
  const {
    usedThisMonth: used,
    monthEndsAt: until,
    tokensPerMonth: most,
  } = access;
  if (used === null || used === undefined) return null;
  const starts = until
    ? `, starts again on ${new Date(until).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' })}`
    : '';
  const reached = most !== null && used >= most ? ', at its limit' : '';
  return `${number(used)} tokens this month${reached}${starts}`;
}

/** Where a question goes is the first thing to know about a model. */
export function sourceTitle(source: ModelSource): string {
  if (source.kind === 'application') {
    return `${source.label}: runs on this cluster`;
  }
  const where = source.country
    ? `answers from ${source.country}, as declared`
    : 'country not declared';
  return `${source.label}: outside the cluster, ${where}`;
}

export function accessLines(access: ModelAccess): string[] {
  const { address, key, model } = access.variables;
  return [
    access.models.join(', '),
    limitsText(access),
    ...[monthText(access)].filter((line): line is string => line !== null),
    access.setIn
      ? `Write its address and key in the application: ${access.setIn}.`
      : `The application reads ${[address, key, model].filter(Boolean).join(', ')}.`,
    ...(access.reason ? [access.reason] : []),
  ];
}

export function withheldLines(models: ClusterModels): string[] {
  return models.withheld.map(
    (provider) =>
      `${provider}: not offered, because the key Flui has for it can also create and delete servers. Make one there that can only use models, then connect it with \`flui inference connect\`.`,
  );
}

export function useLines(used: ModelUse[]): string[] {
  if (!used.length)
    return ['Nothing used yet. Use shows up about a minute late.'];
  const width = Math.max(...used.map((u) => u.model.length));
  return used.map((u) => {
    const tokens = number(u.promptTokens + u.completionTokens);
    const failed = u.failed ? `, ${number(u.failed)} refused or failed` : '';
    return `${u.model.padEnd(width)}  ${number(u.requests)} ${u.requests === 1 ? 'request' : 'requests'}, ${tokens} tokens${failed}`;
  });
}

export function connectionNamed(
  connections: ModelConnection[],
  name: string,
): ModelConnection {
  const found = connections.filter(
    (c) =>
      c.ownerUserId === null &&
      [c.id, c.prefix, c.label].some(
        (known) => known?.toLowerCase() === name.toLowerCase(),
      ),
  );
  if (found.length === 1) return found[0];
  if (found.length) {
    throw new Error(
      `Several connections are called "${name}". Use one of: ${found.map((c) => c.prefix ?? c.id).join(', ')}.`,
    );
  }
  throw new Error(
    `No model connection of this installation is called "${name}".`,
  );
}
