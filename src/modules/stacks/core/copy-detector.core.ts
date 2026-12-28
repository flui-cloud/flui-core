import { isIPv6 } from 'node:net';
import { loadAll } from 'js-yaml';
import type { CopyRefusal } from './stack-snapshot.core';
import {
  FoundName,
  HOST_RUN,
  NamedApp,
  SourceNames,
  inClusterHost,
  isMadeUp,
  isMailbox,
  isOwnSpace,
  nameIn,
} from './source-names.core';

/** What one component of the copy is about to be made of. */
export interface CopyManifests {
  /** What the stack calls it. */
  component: string;
  yaml: string[];
  /** Paths of its configuration files, in the order they were given. */
  files: string[];
}

export interface AllowedDependency {
  name: string;
  slug: string;
  namespace: string;
  /** Empty when it is not known which ones it answers on. */
  ports: number[];
}

export interface CopySurroundings {
  source: SourceNames;
  /** Other applications next to the source or on the cluster of the copy. */
  others: Array<NamedApp & { readable?: boolean }>;
  /** The copy itself. */
  own: { namespace: string; slugs: string[] };
  shared: AllowedDependency[];
  /** Hosts the stack shares as an address. */
  sharedHosts: string[];
  /** Addresses and names of the servers of every cluster. */
  servers: string[];
}

const NAMED = (label: string): string =>
  `It points at "${label}" of the original stack.`;
const PUBLIC = (label: string): string =>
  `It holds a public address of "${label}" of the original stack.`;
const SERVER: string = 'It holds the address of a server of this installation.';
const OUTSIDE: string =
  'It points at something of this installation that is neither in the copy nor shared by the stack.';
const NEIGHBOUR = (label: string): string =>
  `It points at "${label}", which is neither in the copy nor shared by the stack.`;
const SPACE: string = 'It names the place the original stack runs in.';
const MISUSED = (name: string): string =>
  `It uses "${name}", which the stack shares, for more than its address.`;

const DEPTH = 3;
const BASE64 =
  /(?<![A-Za-z0-9+/_-])[A-Za-z0-9+/_-]{8,}={0,2}(?![A-Za-z0-9+/_=-])/g;

function decodeUrl(text: string): string {
  return text.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
}

/** What a JSON or YAML string inside the text says once it is read. */
function unescaped(text: string): string {
  return text
    .replace(/\\u([0-9a-f]{4})/gi, (_, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/\\x([0-9a-f]{2})/gi, (_, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/\\[nrt]/g, ' ')
    .replace(/\\([/"'\\.])/g, '$1');
}

function fromBase64(token: string): string | null {
  const bytes = Buffer.from(token, 'base64');
  const text = bytes.toString('utf8');
  if (!text || text.includes('\uFFFD')) return null;
  // eslint-disable-next-line no-control-regex
  return /[\u0000-\u0008\u000e-\u001f]/.test(text) ? null : text;
}

/** The text and everything it says once decoded, one inside the other. */
export function readingsOf(text: string): string[] {
  const seen = new Set<string>([text]);
  let layer = [text];
  for (let depth = 0; depth < DEPTH && layer.length; depth++) {
    const next: string[] = [];
    for (const written of layer) {
      const compact = written.replace(/\s+/g, '');
      const whole = /^[A-Za-z0-9+/_-]+={0,2}$/.test(compact) ? [compact] : [];
      const found = [
        decodeUrl(written),
        unescaped(written),
        ...[...whole, ...(written.match(BASE64) ?? [])].map(fromBase64),
      ];
      for (const reading of found) {
        if (!reading || seen.has(reading)) continue;
        seen.add(reading);
        next.push(reading);
      }
    }
    layer = next;
  }
  return [...seen];
}

function canonicalV6(address: string): string | null {
  if (!isIPv6(address)) return null;
  return new URL(`http://[${address}]`).hostname;
}

interface Known {
  around: CopySurroundings;
  own: { apps: NamedApp[]; installs: [] };
  hosts: Map<string, string>;
  addresses: Set<string>;
  serverNames: Set<string>;
  sharedHosts: Set<string>;
  ids: Map<string, string>;
}

function knownFrom(around: CopySurroundings): Known {
  const { source, own } = around;
  const addresses = new Set<string>();
  const serverNames = new Set<string>();
  for (const server of around.servers) {
    const lower = server.trim().toLowerCase();
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(lower)) {
      if (!/^(?:127\.|0\.)/.test(lower)) addresses.add(lower);
    } else if (canonicalV6(lower)) addresses.add(canonicalV6(lower));
    else if (lower.length >= 8 && /[-.]/.test(lower)) serverNames.add(lower);
  }
  return {
    around,
    own: {
      apps: own.slugs.map((slug) => ({
        id: slug,
        label: slug,
        name: slug.replace(/-[a-z0-9]+$/, ''),
        slug,
        namespace: own.namespace,
      })),
      installs: [],
    },
    hosts: new Map(source.hosts.map((h) => [h.host.toLowerCase(), h.label])),
    addresses,
    serverNames,
    sharedHosts: new Set(around.sharedHosts.map((h) => h.toLowerCase())),
    ids: new Map(
      [...source.apps, ...source.installs].map((o) => [
        o.id.toLowerCase(),
        o.label,
      ]),
    ),
  };
}

const IPV4 = /(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?![\d.]*\d)/g;
/** `app.203-0-113-7.nip.io`: the address of a server written as a name. */
const DASHED = /(?<![\d-])\d{1,3}(?:-\d{1,3}){3}(?![\d-]*\d)/g;
const IPV6 =
  /(?<![0-9a-z:])[0-9a-f]{0,4}(?::[0-9a-f]{0,4}){2,7}(?![0-9a-z:])/gi;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

function serverIn(text: string, known: Known): string | null {
  const ips = [
    ...(text.match(IPV4) ?? []),
    ...(text.match(DASHED) ?? []).map((run) => run.replaceAll('-', '.')),
    ...(text.match(IPV6) ?? []).map((run) => canonicalV6(run) ?? ''),
  ];
  return ips.some((ip) => known.addresses.has(ip) && !known.sharedHosts.has(ip))
    ? SERVER
    : null;
}

function sharedUse(run: string, rest: string, known: Known): string | null {
  const [label, namespace, ...tail] = run.split('.');
  for (const d of known.around.shared) {
    const found = nameIn(label, { apps: [asNamed(d)], installs: [] });
    if (!found) continue;
    const reached =
      !found.before &&
      /^-(?:svc|pooler|headless)$/.test(found.after) &&
      (namespace === undefined
        ? d.namespace === known.around.own.namespace
        : namespace === d.namespace) &&
      ['', 'svc', 'svc.cluster.local'].includes(tail.join('.'));
    const port = /^:(\d{1,5})(?!\d)/.exec(rest)?.[1];
    const answers =
      !port ||
      !d.ports.length ||
      found.after === '-pooler' ||
      d.ports.includes(Number(port));
    return reached && answers ? 'allowed' : MISUSED(d.name);
  }
  return null;
}

/** What Flui puts after the slug of an application to reach it. */
const HOST_OF = /^-(?:svc|headless|pooler|ha(?:-rw|-ro|-r)?)$/;

/** `redis.flui-system`: a word as ordinary as `redis` is a host next to where it runs. */
function bareHost(
  word: string,
  namespace: string | undefined,
  others: NamedApp[],
): FoundName | null {
  const app =
    namespace &&
    others.find((a) => a.slug === word && a.namespace === namespace);
  return app ? { of: 'app', app, before: '', after: '' } : null;
}

const asNamed = (d: AllowedDependency): NamedApp => ({
  id: d.slug,
  label: d.name,
  name: '',
  slug: d.slug,
  namespace: d.namespace,
});

function hostIn(
  run: string,
  before: string,
  rest: string,
  known: Known,
): string | null {
  if (known.sharedHosts.has(run)) return null;
  const label = known.hosts.get(run);
  if (label) {
    return isMailbox(before, rest) ? null : PUBLIC(label);
  }
  if (known.serverNames.has(run)) return SERVER;
  const shared = sharedUse(run, rest, known);
  if (shared) return shared === 'allowed' ? null : shared;

  const labels = run.split('.');
  return (
    hostOfSource(labels, known) ??
    hostOfOthers(labels, known) ??
    hostOutside(run, labels, known)
  );
}

const isMine = (word: string, known: Known): boolean =>
  nameIn(word, known.own)?.before === '';

function hostOfSource(labels: string[], known: Known): string | null {
  const { source, own } = known.around;
  for (const word of labels) {
    if (isMine(word, known)) continue;
    const found = nameIn(word, source);
    if (found) {
      return NAMED(found.of === 'app' ? found.app.label : found.install.label);
    }
    if (isOwnSpace(word) && word !== own.namespace) {
      if (source.apps.some((a) => a.namespace === word)) return SPACE;
    }
  }
  return null;
}

function hostOfOthers(labels: string[], known: Known): string | null {
  const { others } = known.around;
  for (const [i, word] of labels.entries()) {
    if (isMine(word, known)) continue;
    const reached = (app: NamedApp, after: string) =>
      isMadeUp(app) || (HOST_OF.test(after) && word.startsWith(app.slug));
    const other =
      nameIn(word, { apps: others, installs: [] }, reached) ??
      bareHost(word, labels[i + 1], others);
    if (other?.of !== 'app') continue;
    const { label, readable } = other.app as (typeof others)[number];
    return readable ? NEIGHBOUR(label) : OUTSIDE;
  }
  return null;
}

function hostOutside(
  run: string,
  labels: string[],
  known: Known,
): string | null {
  const { own } = known.around;
  const inside = inClusterHost(run);
  if (inside) {
    const { service, namespace } = inside;
    if (service === 'kubernetes' && namespace === 'default') return null;
    return namespace === own.namespace && isMine(service, known)
      ? null
      : OUTSIDE;
  }
  const [, second] = labels;
  return labels.length === 2 && isOwnSpace(second) && second !== own.namespace
    ? OUTSIDE
    : null;
}

function findIn(text: string, known: Known): string | null {
  let vague: string | null = null;
  for (const reading of readingsOf(text)) {
    for (const id of reading.match(UUID) ?? []) {
      const label = known.ids.get(id.toLowerCase());
      if (label) return NAMED(label);
    }
    for (const match of reading.matchAll(HOST_RUN)) {
      const end = match.index + match[0].length;
      const finding = hostIn(
        match[0].toLowerCase(),
        reading.slice(0, match.index),
        reading.slice(end),
        known,
      );
      if (finding && finding !== SPACE) return finding;
      vague ??= finding;
    }
    const server = serverIn(reading, known);
    if (server) return server;
  }
  return vague;
}

/** Fields whose whole value is the name of an object, where even an ordinary word is one. */
const NAME_FIELDS = new Set([
  'claimName',
  'secretName',
  'serviceName',
  'app',
  'app.kubernetes.io/name',
  'app.kubernetes.io/instance',
]);

function namesObject(
  path: string[],
  known: Known,
  value: string,
): string | null {
  const last = path.at(-1);
  const structural =
    NAME_FIELDS.has(last) ||
    path.join('.') === 'metadata.name' ||
    (last === 'name' && /(?:Ref|scaleTargetRef)$/.test(path.at(-2) ?? ''));
  if (!structural) return null;
  if (known.own.apps.some((a) => a.slug === value)) return null;
  const app = known.around.source.apps.find(
    (a) => a.slug === value || a.objects?.includes(value),
  );
  return app ? NAMED(app.label) : null;
}

interface Leaf {
  path: string[];
  value: string;
}

function leavesOf(value: unknown, path: string[] = []): Leaf[] {
  if (typeof value === 'string') return [{ path, value }];
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, v]) =>
    leavesOf(v, [...path, key]),
  );
}

type Document = Record<string, any>;

const at = (document: unknown, path: string[]): any =>
  path.reduce<any>((value, key) => value?.[key], document);

/** Where a value is, in words. What it holds is never among them. */
function fieldOf(document: Document, path: string[], files: string[]): string {
  const { kind } = document;
  const last = path.at(-1);
  if (
    (kind === 'ConfigMap' || kind === 'Secret') &&
    /^(?:string|binary)?data$/i.test(path[0])
  ) {
    const file = /^file-(\d+)$/.exec(path[1])?.[1];
    return file && files[Number(file)]
      ? `configuration file ${files[Number(file)]}`
      : `variable ${path[1]}`;
  }
  const parts = path.map((key, i) => ({ key, i }));
  const container = parts.find(({ key }) => /[cC]ontainers$/.test(key));
  if (container) {
    const [index, section] = path.slice(container.i + 1);
    const own = at(document, path.slice(0, container.i + 2));
    const helper = container.key === 'initContainers' || index !== '0';
    const which = helper ? ` of helper container ${own?.name ?? index}` : '';
    if (section === 'env') {
      const env = at(document, path.slice(0, container.i + 4));
      return `variable ${env?.name ?? ''}${which}`;
    }
    if (section === 'command' || section === 'args') {
      if (kind === 'CronJob' && !helper) return jobOf(document);
      return `start command${which}`;
    }
    if (section?.endsWith('Probe')) return `health check${which}`;
    return `${section ?? 'settings'}${which}`;
  }
  if (path.includes('annotations')) return `annotation ${last}`;
  if (path.includes('labels') || path.includes('matchLabels')) {
    return `label ${last}`;
  }
  if (last === 'claimName' || path.includes('volumeClaimTemplates')) {
    return 'volume';
  }
  return kind === 'CronJob' ? jobOf(document) : 'name';
}

const jobOf = (document: Document): string =>
  `scheduled job ${document.metadata?.labels?.['flui.cloud/scheduled-job'] ?? document.metadata?.name}`;

/** The image is where the code comes from, not something the copy talks to. */
const isImage = (path: string[]): boolean =>
  path.at(-1) === 'image' ||
  path.at(-1) === 'apiVersion' ||
  path.at(-1) === 'kind';

/**
 * Reads the finished manifests of a copy and says where they still reach the
 * source, or anything else of this installation the stack does not share. It
 * reads what is about to be applied, so nothing that made it can hide a name.
 */
export function detectReferences(
  manifests: CopyManifests[],
  around: CopySurroundings,
): CopyRefusal[] {
  const known = knownFrom(around);
  const refused = new Map<string, CopyRefusal>();
  for (const { component, yaml, files } of manifests) {
    const documents = yaml
      .flatMap((text) => loadAll(text) as Document[])
      .filter((d) => d && typeof d === 'object');
    for (const document of documents) {
      const encoded = document.kind === 'Secret';
      for (const { path, value } of leavesOf(document)) {
        if (isImage(path)) continue;
        const read =
          encoded && path[0] === 'data'
            ? Buffer.from(value, 'base64').toString('utf8')
            : value;
        const reason = findIn(read, known) ?? namesObject(path, known, value);
        if (!reason) continue;
        const refusal = {
          component,
          field: fieldOf(document, path, files),
          reason,
        };
        refused.set(JSON.stringify(refusal), refusal);
      }
    }
  }
  return [...refused.values()];
}
