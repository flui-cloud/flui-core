import { createHash } from 'node:crypto';

/** What an application may call with its key: answers, embeddings, and the list of its models. */
export const KEY_ROUTES = [
  '/v1/chat/completions',
  '/v1/completions',
  '/v1/embeddings',
  '/v1/models',
];

/**
 * The gateway limits what a key spends, not its tokens, and knows no price of
 * most models. Every model is given the same one, so that what it counts is
 * tokens: one unit is a million.
 */
const PER_TOKEN = 1e-6;
const MANAGED = 'flui-';

export const tokensOf = (spent: number): number =>
  Math.round(spent / PER_TOKEN);

export const NO_MODELS_GIVEN = 'NO_MODELS_GIVEN';

export const DEFAULT_VARIABLES: AccessVariables = {
  address: 'OPENAI_BASE_URL',
  key: 'OPENAI_API_KEY',
  model: 'OPENAI_MODEL',
};

export interface AccessVariables {
  address: string;
  key: string;
  /** Carries the first model of the list. Left out when the application names its own. */
  model?: string;
  /** How that model is written, when it is not by its name alone: `vllm/{model}`. */
  modelAs?: string;
  /** What else the application needs to be told to use a model of this address. */
  fixed?: Record<string, string>;
  /**
   * Where the application keeps the private addresses it may call, when it
   * refuses all the others. People add their own, so Flui adds and removes
   * only the ones of the gateway.
   */
  reach?: string;
  /** What Flui added there. */
  reached?: string[];
  /** Where a person writes the address and the key, when the application reads no variable for them. */
  setIn?: string;
  /** How the key is pasted there, when not alone: `Bearer {key}`. */
  pasteAs?: string;
}

const listed = (value: string | undefined): string[] =>
  (value ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);

/** The list of addresses without the ones Flui added before, and with the ones it adds now. */
export function reachWith(
  value: string | undefined,
  before: string[],
  now: string[],
): string {
  const others = listed(value).filter((entry) => !before.includes(entry));
  return [...new Set([...others, ...now])].join(',');
}

export const plainNamesOf = (v: AccessVariables): string[] =>
  [v.address, v.model, ...Object.keys(v.fixed ?? {})].filter(Boolean);

export const namesOf = (v: AccessVariables): string[] => [
  ...plainNamesOf(v),
  v.key,
];

/** What is written in the open: everything but the key. */
export const plainValuesOf = (
  v: AccessVariables,
  address: string,
  model: string,
): Record<string, string> => ({
  ...v.fixed,
  [v.address]: address,
  ...(v.model && {
    [v.model]: (v.modelAs ?? '{model}').replace('{model}', () => model),
  }),
});

/** Where models come from: an account with a provider, or an application of the cluster. */
export interface ModelOrigin {
  prefix: string;
  address: string;
  secret: string | null;
}

export interface WantedAccess {
  id: string;
  models: string[];
  tokensPerMonth: number | null;
  requestsPerMinute: number | null;
  secret: string;
}

export interface GatewayModel {
  id: string;
  name: string;
  upstream: string;
  address: string;
  secret: string | null;
  perToken: number;
}

export interface GatewayKey {
  alias: string;
  /** Who the use is counted for. It stays the same when the key is replaced. */
  owner: string;
  secret: string;
  models: string[];
  budget: number | null;
  requestsPerMinute: number | null;
}

export interface GatewaySetup {
  models: GatewayModel[];
  keys: GatewayKey[];
}

/** `mistral/open-large` is `open-large` of `mistral`. The name of a model may have slashes of its own. */
export function splitModelName(
  name: string,
): { prefix: string; model: string } | null {
  const at = name.indexOf('/');
  if (at < 1 || at === name.length - 1) return null;
  return { prefix: name.slice(0, at), model: name.slice(at + 1) };
}

const digest = (...parts: unknown[]): string =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex');

/** The gateway cannot change a key, so another key goes by another name. */
export const ownerOf = (accessId: string): string => `${MANAGED}${accessId}`;

export function keyAliasOf(
  access: Pick<WantedAccess, 'id' | 'secret'>,
): string {
  return `${ownerOf(access.id)}-${digest(access.secret).slice(0, 12)}`;
}

/**
 * What the gateway has to hold: only the models an application uses, so that
 * the key of a provider nobody chose never reaches the cluster.
 */
export function gatewaySetup(
  accesses: WantedAccess[],
  origins: ModelOrigin[],
): GatewaySetup {
  const byPrefix = new Map(origins.map((origin) => [origin.prefix, origin]));
  const models = new Map<string, GatewayModel>();
  const keys = accesses.map((access) => {
    const known = access.models.filter((name) => {
      const parts = splitModelName(name);
      const origin = parts && byPrefix.get(parts.prefix);
      if (!origin) return false;
      models.set(name, {
        id: `${MANAGED}${digest(name, origin.address, origin.secret).slice(0, 32)}`,
        name,
        upstream: parts.model,
        address: origin.address,
        secret: origin.secret,
        perToken: PER_TOKEN,
      });
      return true;
    });
    return {
      alias: keyAliasOf(access),
      owner: ownerOf(access.id),
      secret: access.secret,
      models: known,
      budget:
        access.tokensPerMonth === null
          ? null
          : access.tokensPerMonth * PER_TOKEN,
      requestsPerMinute: access.requestsPerMinute,
    };
  });
  return {
    models: [...models.values()].sort((a, b) => a.name.localeCompare(b.name)),
    // A key without models may use every model of the gateway.
    keys: keys
      .filter((key) => key.models.length)
      .sort((a, b) => a.alias.localeCompare(b.alias)),
  };
}

export function setupFingerprint(setup: GatewaySetup): string {
  return digest(setup);
}

export interface GatewayPresent {
  modelIds: string[];
  keys: { alias: string; owner: string | null; spent: number }[];
}

export interface GatewayChanges {
  addModels: GatewayModel[];
  removeModels: string[];
  /** With what the key it replaces had already used this month. */
  addKeys: (GatewayKey & { spent: number })[];
  updateKeys: GatewayKey[];
  removeKeys: string[];
}

/** Leaves alone what somebody added to the gateway by hand. */
export function gatewayChanges(
  setup: GatewaySetup,
  present: GatewayPresent,
): GatewayChanges {
  const wantedIds = new Set(setup.models.map((model) => model.id));
  const wantedKeys = new Set(setup.keys.map((key) => key.alias));
  const ids = new Set(present.modelIds);
  const aliases = new Set(present.keys.map((key) => key.alias));
  const spentBy = (owner: string) =>
    Math.max(
      0,
      ...present.keys.filter((k) => k.owner === owner).map((k) => k.spent),
    );
  const ours = (name: string) => name.startsWith(MANAGED);
  return {
    addModels: setup.models.filter((model) => !ids.has(model.id)),
    removeModels: [...ids].filter((id) => ours(id) && !wantedIds.has(id)),
    addKeys: setup.keys
      .filter((key) => !aliases.has(key.alias))
      .map((key) => ({ ...key, spent: spentBy(key.owner) })),
    updateKeys: setup.keys.filter((key) => aliases.has(key.alias)),
    removeKeys: [...aliases].filter((a) => ours(a) && !wantedKeys.has(a)),
  };
}

/** Models of an access that nothing answers for any more. */
export function modelsLost(
  access: Pick<WantedAccess, 'models'>,
  origins: Pick<ModelOrigin, 'prefix'>[],
): string[] {
  const prefixes = new Set(origins.map((origin) => origin.prefix));
  return access.models.filter((name) => {
    const parts = splitModelName(name);
    return !parts || !prefixes.has(parts.prefix);
  });
}
