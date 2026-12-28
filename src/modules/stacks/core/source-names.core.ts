/* eslint-disable sonarjs/regex-complexity --
   A form that is recognised is one expression, so what it lets through can be
   read in one place; the specs try each of them. */
/** An application as others can name it. */
export interface NamedApp {
  id: string;
  /** What messages call it. */
  label: string;
  /** Its display name, which Flui starts the slug with. */
  name: string;
  slug: string;
  namespace: string;
  /** Names of its objects that do not follow from the slug alone. */
  objects?: string[];
}

/** An install and the name everything in it starts with. */
export interface NamedInstall {
  id: string;
  label: string;
  slug: string;
}

export interface PublicHost {
  host: string;
  app: string;
  label: string;
}

export interface SourceNames {
  apps: NamedApp[];
  installs: NamedInstall[];
  hosts: PublicHost[];
  shared: Array<NamedApp & { dependency: string }>;
  /** Shared dependencies that are an address and not an application. */
  sharedHosts: Array<{ host: string; dependency: string }>;
}

export type FoundName =
  | { of: 'app'; app: NamedApp; before: string; after: string }
  | { of: 'install'; install: NamedInstall; before: string; after: string };

/** Everything Flui puts after an application's slug. */
const DERIVED =
  /^-(?:svc|headless|config|secret|hpa|queue|pooler(?:-upstream(?:-fwd)?)?|ha(?:-rw|-ro|-r|-\d+)?|binlog-shipper|ghcr-pull|\d+)$/;

const words = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

/**
 * Whether a slug can only be that application's. Flui ends the slugs it makes
 * with random characters, so `shop-k3x9ab` is a name wherever it is written;
 * `db`, which somebody chose, is also an ordinary word.
 */
export function isDistinctive(app: { slug: string; name?: string }): boolean {
  const [, ...rest] = app.slug.split('-');
  return isMadeUp(app) || (rest.length >= 2 && app.slug.length >= 12);
}

/** Whether it ends with those characters, so it is no name a program or a tool goes by. */
export function isMadeUp(app: { slug: string; name?: string }): boolean {
  const { slug } = app;
  const name = app.name ? words(app.name) : '';
  if (name && slug.startsWith(`${name}-`)) {
    const rest = slug.slice(name.length + 1);
    if (/^[a-z0-9]{5,8}$/.test(rest) && slug.length >= 7) return true;
  }
  const [, ...rest] = slug.split('-');
  return rest.some((part) => /^(?=.*\d)[a-z0-9]{5,8}$/.test(part));
}

function within(
  word: string,
  owner: { slug: string; name?: string; objects?: string[] },
): { before: string; after: string } | null {
  const slug = owner.slug.toLowerCase();
  if (!word.includes(slug)) return null;
  const isObject = word !== slug && !!owner.objects?.includes(word);
  if (isDistinctive(owner)) {
    const at = `-${word}-`.indexOf(`-${slug}-`);
    if (at < 0) return null;
    return { before: word.slice(0, at), after: word.slice(at + slug.length) };
  }
  if (!word.startsWith(slug)) {
    const at = isObject ? word.indexOf(slug) : -1;
    return at < 0
      ? null
      : { before: word.slice(0, at), after: word.slice(at + slug.length) };
  }
  const after = word.slice(slug.length);
  return DERIVED.test(after) || isObject ? { before: '', after } : null;
}

/** The application or install a whole word is the name of, or the name of something of. */
export function nameIn(
  word: string,
  names: Pick<SourceNames, 'apps' | 'installs'>,
  /** An application a word stands for only in some forms; the word goes with what follows it. */
  accepts: (app: NamedApp, after: string) => boolean = () => true,
): FoundName | null {
  const lower = word.toLowerCase();
  let best: FoundName | null = null;
  let length = 0;
  for (const app of names.apps) {
    const found = app.slug.length > length ? within(lower, app) : null;
    if (!found || !accepts(app, found.after)) continue;
    best = { of: 'app', app, ...found };
    length = app.slug.length;
  }
  for (const install of names.installs) {
    const found = install.slug.length > length ? within(lower, install) : null;
    if (!found) continue;
    best = { of: 'install', install, ...found };
    length = install.slug.length;
  }
  return best;
}

/** Words, and hosts made of them. Anything else, underscores included, ends one. */
export const HOST_RUN = /[a-z0-9-]+(?:\.[a-z0-9-]+)*/gi;

/** Whether a host is reached from inside the cluster only, and by which names. */
export function inClusterHost(
  run: string,
): { service: string; namespace: string } | null {
  const labels = run.toLowerCase().split('.');
  const svc = labels.indexOf('svc');
  if (svc < 2) return null;
  const tail = labels.slice(svc).join('.');
  if (tail !== 'svc' && tail !== 'svc.cluster.local') return null;
  return { service: labels[svc - 2], namespace: labels[svc - 1] };
}

/** A space Flui made for a project, an instance or a person; other names are ordinary words. */
export function isOwnSpace(namespace: string): boolean {
  return /^(?:p|i|user)-[a-z0-9-]+$/.test(namespace);
}

const BEFORE_MAILBOX = /[\s"'<,;:=(]/;
const LONGEST_TOKEN = 2048;

/**
 * Whether a host after `before` is where somebody has their mail, as in
 * `ops@shop.example.com`: it writes to them and connects to nothing.
 */
export function isMailbox(before: string, rest: string): boolean {
  if (!before.endsWith('@') || /^:[\d/~]/.test(rest)) return false;
  const near = before.slice(-LONGEST_TOKEN);
  const name = /[\w.+-]{1,64}@$/.exec(near.slice(-65));
  if (!name) return false;
  const start = near.length - name[0].length;
  if (start > 0 && !BEFORE_MAILBOX.test(near[start - 1])) return false;
  if (
    /\b(?:ssh|scp|sftp|rsync)\s[^\n]{0,200}$/.test(
      near.slice(0, start).slice(-210),
    )
  ) {
    return false;
  }
  let token = start;
  while (token > 0 && !/\s/.test(near[token - 1])) token--;
  return !near.slice(token, start).includes('://');
}
