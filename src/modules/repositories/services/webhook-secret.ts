import { v4 as uuidv4 } from 'uuid';

/**
 * The variable a generated workflow keeps its webhook credential in, and the
 * one secret a whole repository shared before each application had its own.
 * Workflows committed back then still read it.
 */
export const FLUI_WEBHOOK_SECRET = 'FLUI_WEBHOOK_TOKEN';

export const OWN_TOKEN_PREFIX = 'flui_wh_';

/**
 * The repository secret one application's builds report back with. Slugs are
 * lowercase letters, digits and dashes, so no two of them share a name.
 */
export function webhookSecretName(slug: string): string {
  return `${FLUI_WEBHOOK_SECRET}_${slug.toUpperCase().replaceAll('-', '_')}`;
}

/** Whether a token was minted for one application, not for its repository. */
export function isOwnWebhookToken(token: string | null | undefined): boolean {
  return token?.startsWith(OWN_TOKEN_PREFIX) ?? false;
}

/**
 * The token to write into an application's secret before its workflow is
 * committed. Its own one is kept: the workflow already in the repository reads
 * the same secret. One the repository shared is replaced when the new workflow
 * replaces the old one, and kept while a pull request leaves the old one in
 * use, so that both can be answered.
 */
export function webhookTokenFor(
  current: string | null | undefined,
  proposed = false,
): string {
  if (current && (proposed || isOwnWebhookToken(current))) return current;
  return `${OWN_TOKEN_PREFIX}${uuidv4()}`;
}

const REPAIRED_TOKEN_PREFIX = 'flui_wr_';

/** A new value for the secret a repository still shares. */
export function newSharedWebhookToken(): string {
  return `${REPAIRED_TOKEN_PREFIX}${uuidv4()}`;
}

export function isRepairedWebhookToken(
  token: string | null | undefined,
): boolean {
  return token?.startsWith(REPAIRED_TOKEN_PREFIX) ?? false;
}

export function readsOwnWebhookSecret(workflow: string, slug: string): boolean {
  return new RegExp(String.raw`secrets\.${webhookSecretName(slug)}\b`).test(
    workflow,
  );
}

/** Older workflows carry their token as text, and newer ones read their own secret. */
export function readsSharedWebhookSecret(workflow: string): boolean {
  return new RegExp(String.raw`secrets\.${FLUI_WEBHOOK_SECRET}\b`).test(
    workflow,
  );
}
