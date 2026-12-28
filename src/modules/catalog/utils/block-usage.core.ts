import { ApplicationEntity } from '../../applications/entities/application.entity';

type Reader = Pick<
  ApplicationEntity,
  | 'env'
  | 'configFiles'
  | 'sourceConfig'
  | 'startCommand'
  | 'command'
  | 'companions'
  | 'k8sNamespace'
> & {
  /** The commands it runs on a schedule. */
  scheduled?: string[];
};

type Block = Pick<ApplicationEntity, 'slug' | 'k8sNamespace' | 'pooler'>;

/**
 * Only `no` says it does not use the block. `unread`: a value it holds could
 * not be opened. `mentioned`: the block's name is there without an address, as
 * when the address is put together from more than one value.
 */
export type BlockReading = 'yes' | 'no' | 'unread' | 'mentioned';

const escape = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);

/** What can stand before an address, also when the text escapes its own line ends or is part of a URL. */
const BEFORE = String.raw`(?:^|[^a-z0-9-]|\\[nrt]|\\u[0-9a-f]{4}|%[0-9a-f]{2})`;

/**
 * Whether an application is set up to reach a building block: it takes a
 * value from the block's credentials, or something it was given names the
 * block's address. `reveal` opens a value kept encrypted, where a connection
 * string pasted by hand usually is.
 */
export function readsBlock(
  reader: Reader,
  block: Block,
  reveal: (value: string) => string,
): BlockReading {
  const secrets = new Set([`${block.slug}-secret`, `${block.slug}-pooler`]);
  const {
    sidecars = [],
    initContainers = [],
    volumes = [],
  } = reader.companions ?? {};
  const companions = [...sidecars, ...initContainers];
  const taken = [
    ...(reader.env ?? []).map((e) => e.externalSecretRef?.secretName),
    ...companions.flatMap((c) => (c.env ?? []).map((e) => e.secretRef?.name)),
    ...volumes.map((v) => v.secret?.secretName),
  ];
  if (
    reader.k8sNamespace === block.k8sNamespace &&
    taken.some((name) => name && secrets.has(name))
  ) {
    return 'yes';
  }

  const env = (reader.env ?? [])
    .filter((e) => !e.externalSecretRef && e.value)
    .map((e) => (e.secret ? opened(e.value, reveal) : e.value));
  const texts = textsIn([
    env,
    reader.configFiles,
    reader.sourceConfig,
    reader.startCommand,
    reader.command,
    companions.map((c) => [c.command, (c.env ?? []).map((e) => e.value)]),
    reader.scheduled,
  ]);
  const { address, name } = patternsOf(block);
  if (texts.some((text) => address.test(text))) return 'yes';
  if (texts.some((text) => name.test(text))) return 'mentioned';
  return env.includes(null) ? 'unread' : 'no';
}

function patternsOf(block: Block): { address: RegExp; name: RegExp } {
  const slug = escape(block.slug);
  const ip = block.pooler?.upstreamClusterIP;
  const inside = `${BEFORE}${slug}-(?:svc|pooler(?:-upstream(?:-fwd)?)?|headless|ha(?:-rw|-ro|-r)?)(?![a-z0-9-])`;
  return {
    address: new RegExp(
      ip
        ? String.raw`${inside}|(?<![0-9.])${escape(ip)}(?![0-9]|\.[0-9])`
        : inside,
      'i',
    ),
    name: new RegExp(`${BEFORE}${slug}(?!-?[a-z0-9])`, 'i'),
  };
}

/** Every text in a value, as it is: put through JSON, a line end would become a letter. */
function textsIn(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (!value || typeof value !== 'object') return [];
  return Object.values(value).flatMap(textsIn);
}

/** Null when it is encrypted and does not open. A secret can also have been stored as it is. */
function opened(
  value: string,
  reveal: (value: string) => string,
): string | null {
  try {
    return reveal(value);
  } catch {
    return looksEncrypted(value) ? null : value;
  }
}

/** Base64 long enough to hold what the platform cipher puts before the text. */
function looksEncrypted(value: string): boolean {
  return (
    value.length % 4 === 0 &&
    /^[A-Za-z0-9+/]+={0,2}$/.test(value) &&
    Buffer.from(value, 'base64').length >= 32
  );
}
