import * as catalogue from './catalogue.json';

export type TryMode = 'showcase' | 'docker' | 'playground';
export type TryState =
  | 'open'
  | 'waiting-list'
  | 'paused'
  | 'soon'
  | 'unreachable'
  | 'unknown';

export interface TryWay {
  mode: TryMode;
  title: string;
  nature: string;
  summary: string;
  state: TryState;
  links: { label: string; url: string }[];
}

export const CATALOGUE = catalogue;
export const TRY_MODES = catalogue.modes.map((m) => m.id) as TryMode[];

const STATES = new Set<TryState>([
  'open',
  'waiting-list',
  'paused',
  'soon',
  'unreachable',
]);

export const SCENARIOS = catalogue.scenarios
  .filter((s) => s.modes.includes('docker'))
  .map((s) => s.id);

export function waysUrl(env: NodeJS.ProcessEnv = process.env): string {
  return (
    env.FLUI_TRY_WAYS_URL?.trim() ||
    new URL('/ways', catalogue.server.url).toString()
  );
}

function webLinks(value: unknown): TryWay['links'] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (link): link is { label: string; url: string } =>
      typeof link?.label === 'string' &&
      typeof link?.url === 'string' &&
      /^https?:\/\//.test(link.url),
  );
}

/**
 * Only the state and the web addresses come from the public server. What runs on
 * this computer comes from the catalogue shipped with the CLI.
 */
export function mergeWays(answer: unknown): TryWay[] {
  const said = (answer as { ways?: Record<string, unknown>[] } | null)?.ways;
  return catalogue.modes.map((mode) => {
    const live = Array.isArray(said)
      ? said.find((w) => w?.mode === mode.id)
      : undefined;
    const state = live?.state as TryState;
    return {
      mode: mode.id as TryMode,
      title: mode.title,
      nature: mode.nature,
      summary: mode.summary,
      state: STATES.has(state) ? state : 'unknown',
      links: mode.id === 'docker' ? [] : webLinks(live?.links),
    };
  });
}

export async function readWays(
  fetcher: typeof fetch = fetch,
): Promise<TryWay[]> {
  try {
    const answer = await fetcher(waysUrl(), {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(4000),
    });
    return mergeWays(answer.ok ? await answer.json() : null);
  } catch {
    return mergeWays(null);
  }
}
