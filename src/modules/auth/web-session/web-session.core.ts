import { createHash, randomBytes } from 'node:crypto';
import { stripTrailingSlashes } from '../../../common/utils/url.util';

export const SESSION_ENDED_CODE = 'SESSION_ENDED';
export const SIGN_IN_UNAVAILABLE_CODE = 'SIGN_IN_UNAVAILABLE';
export const SIGN_IN_EXPIRED_CODE = 'SIGN_IN_EXPIRED';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const SIGN_IN_TTL_MS = 10 * MINUTE;
/** How long an access token is used before the identity provider is asked again. */
export const RENEW_EVERY_MS = 15 * MINUTE;
/** An access token this close to its end is renewed first. */
export const RENEW_BEFORE_MS = MINUTE;
/** While the provider does not answer, it is asked again after this long. */
export const RENEW_BACKOFF_MS = MINUTE;
export const SEEN_EVERY_MS = MINUTE;

const positive = (raw: string | undefined, fallback: number): number => {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

export interface SessionLife {
  idleMs: number;
  maxMs: number;
}

export function sessionLife(env: NodeJS.ProcessEnv = process.env): SessionLife {
  return {
    idleMs: positive(env.FLUI_WEB_SESSION_IDLE_DAYS, 7) * DAY,
    maxMs: positive(env.FLUI_WEB_SESSION_MAX_DAYS, 30) * DAY,
  };
}

export const secretValue = (): string => randomBytes(32).toString('base64url');

export const hashOf = (value: string): string =>
  createHash('sha256').update(value).digest('hex');

export const challengeOf = (verifier: string): string =>
  createHash('sha256').update(verifier).digest('base64url');

/** `__Host-` makes the browser refuse the cookie from any other host, or without TLS. */
export const cookieName = (base: string, secure: boolean): string =>
  secure ? `__Host-${base}` : base;

export function readCookie(
  header: string | undefined,
  name: string,
): string | null {
  if (typeof header !== 'string') return null;
  for (const part of header.split(';')) {
    const at = part.indexOf('=');
    if (at < 0 || part.slice(0, at).trim() !== name) continue;
    return part.slice(at + 1).trim() || null;
  }
  return null;
}

/**
 * The pages allowed to act with the cookie. Narrower than the CORS list on
 * purpose: an application published under the same domain is the same *site* to
 * the browser, which sends it the cookie, and must not act as the person who
 * opened it.
 */
export function isDashboardOrigin(
  origin: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!origin) return false;
  const named = [
    env.FRONTEND_URL,
    env.DASHBOARD_URL,
    ...(env.CORS_ORIGINS ?? '').split(','),
  ]
    .map((url) => originOf(url))
    .filter(Boolean);
  if (named.includes(origin)) return true;
  return (
    env.NODE_ENV !== 'production' &&
    /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)
  );
}

function originOf(url: string | undefined): string | null {
  const text = stripTrailingSlashes((url ?? '').trim());
  if (!text) return null;
  try {
    return new URL(text).origin;
  } catch {
    return null;
  }
}

/** A path of the dashboard itself, never another site. */
export function safeReturnPath(path: unknown): string {
  if (typeof path !== 'string' || path.length > 2048) return '/';
  if (!path.startsWith('/') || /^\/[/\\]/.test(path)) return '/';
  // eslint-disable-next-line no-control-regex
  return /[\u0000-\u001f\\]/.test(path) ? '/' : path;
}

export interface TokenAge {
  accessExpiresAt?: Date | null;
  renewedAt: Date;
}

export type TokenUse = 'use' | 'renew-soon' | 'renew-first';

/** `renew-soon`: still good if the provider does not answer. `renew-first`: not. */
export function tokenUse(
  row: TokenAge,
  now: Date,
  renewable: boolean,
): TokenUse {
  const left = (row.accessExpiresAt?.getTime() ?? 0) - now.getTime();
  if (left <= 0) return 'renew-first';
  if (!renewable) return 'use';
  if (left <= RENEW_BEFORE_MS) return 'renew-soon';
  return now.getTime() - row.renewedAt.getTime() >= RENEW_EVERY_MS
    ? 'renew-soon'
    : 'use';
}

/** A name a person recognises among their devices; never the raw header. */
export function deviceOf(userAgent: string | undefined): string {
  const ua = userAgent ?? '';
  const system =
    [
      [/iPhone/, 'iPhone'],
      [/iPad/, 'iPad'],
      [/Android/, 'Android'],
      [/Macintosh|Mac OS X/, 'Mac'],
      [/Windows/, 'Windows'],
      [/CrOS/, 'ChromeOS'],
      [/Linux/, 'Linux'],
    ].find(([pattern]) => (pattern as RegExp).test(ua))?.[1] ?? null;
  const browser =
    [
      [/Edg(e|A|iOS)?\//, 'Edge'],
      [/Firefox|FxiOS/, 'Firefox'],
      [/SamsungBrowser/, 'Samsung Internet'],
      [/Chrome|CriOS/, 'Chrome'],
      [/Safari/, 'Safari'],
    ].find(([pattern]) => (pattern as RegExp).test(ua))?.[1] ?? null;
  if (browser && system) return `${browser} on ${system as string}`;
  return ((browser ?? system) as string | null) ?? 'Unknown device';
}
