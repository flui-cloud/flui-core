/* eslint-disable sonarjs/regex-complexity, sonarjs/function-return-type --
   A form that is recognised is one expression, so what it lets through can be
   read in one place; the specs try each of them. */
import type { ApplicationEnvVar } from '../../applications/interfaces/source-config.interface';
import type { CatalogEnvVar } from '../../catalog/interfaces/catalog-manifest.interface';
import {
  DEFAULT_CERTIFICATE_DAYS,
  DEFAULT_KEY_BITS,
  isBcrypt,
  isCertificate,
  isGeneratedKey,
} from '../../catalog/utils/catalog-key-material';
import {
  CopyText,
  Hole,
  KnownSecret,
  compileText,
  flatten,
  holesOf,
  isStrong,
  wordsOf,
} from './copy-text.core';
import { pointsOutside } from './copy-outside.core';
import {
  URL_WITH_LOGIN,
  hasLiteralSecret,
  looksHeld,
} from './copy-secrets.core';
import { SourceNames, nameIn } from './source-names.core';

/** How Flui draws a value of its own; never the value. */
export type DrawRule =
  | { draw: 'random'; length: number; format?: 'base64url' | 'hex' }
  | { draw: 'rsa'; bits: 2048 | 3072 | 4096; format: 'pkcs8' | 'pkcs1' }
  | {
      draw: 'certificate';
      of: string;
      /** Null: the name of the install. */
      commonName: string | null;
      days: number;
      base64: boolean;
    }
  | { draw: 'bcrypt'; of: string };

/** Why a value stays with the source until a person decides. */
export type HeldBack =
  | 'secret'
  | 'chosen'
  | 'waiting'
  | 'address'
  | 'shared'
  /** Of the source, for a copy that runs code of another repository. */
  | 'fork';

export interface CopyVariable {
  name: string;
  secret: boolean;
  source?: ApplicationEnvVar['source'];
  /** What it is in the copy. Exactly one of these is set. */
  text?: CopyText;
  draws?: DrawRule;
  /** Read from the secret of another component. */
  linked?: { app: string; after: string; key: string };
  /** Set when some of `text` is what the source wrote, and no rule knows what it is. */
  asIs?: true;
  /** The variable of the source it stands for. Its value is not here. */
  original?: {
    applicationId: string;
    variable: string;
    why: HeldBack;
    /** Why its value cannot be taken along even when somebody asks for it. */
    shut?: 'elsewhere' | 'sealed';
  };
}

/** A variable as it is read, opened. Lives in memory only. */
export interface OpenVariable {
  name: string;
  /** Null when it could not be opened. */
  value: string | null;
  secret: boolean;
  source?: ApplicationEnvVar['source'];
  pending?: boolean;
  generated?: boolean;
  externalSecretRef?: { secretName: string; key: string };
  /** What the catalog says of it, for a component installed from there. */
  declared?: CatalogEnvVar;
}

export interface VariableOwner {
  id: string;
  variables: OpenVariable[];
  /** Everybody can read the definition it was installed from. */
  publicDefinition: boolean;
  /** The install it belongs to, and which part of it this is. */
  install?: string;
  part?: string;
}

const MIN_DRAWN = 16;
const MAX_DRAWN = 256;

function declaredRule(declared?: CatalogEnvVar): DrawRule | null {
  const from = declared?.valueFrom;
  if (!from) return null;
  if (isGeneratedKey(from)) {
    return {
      draw: 'rsa',
      bits: from.bits ?? DEFAULT_KEY_BITS,
      format: from.format ?? 'pkcs8',
    };
  }
  if (isCertificate(from)) {
    return {
      draw: 'certificate',
      of: from.certificateFor,
      commonName: from.commonName ?? null,
      days: from.validDays ?? DEFAULT_CERTIFICATE_DAYS,
      base64: from.encoding === 'base64',
    };
  }
  if (isBcrypt(from)) return { draw: 'bcrypt', of: from.bcryptOf };
  if ('generate' in from) {
    return {
      draw: 'random',
      length: from.length,
      format: from.format ?? 'base64url',
    };
  }
  return null;
}

/** `valueFrom.generate` of a flui.yaml keeps only that it was drawn; its shape says the rest. */
function drawnLike(value: string | null): DrawRule {
  const length = Math.min(Math.max(value?.length ?? 32, MIN_DRAWN), MAX_DRAWN);
  if (value && /^[0-9a-f]+$/.test(value)) {
    return { draw: 'random', length, format: 'hex' };
  }
  return value && /[-_]/.test(value)
    ? { draw: 'random', length, format: 'base64url' }
    : { draw: 'random', length };
}

/** Settings of a connection address that are never credentials. */
const URL_SETTINGS =
  /^(?:\?(?:&?(?:sslmode|schema|pgbouncer|connection_limit|pool_timeout|connect_timeout|charset|parseTime|authSource|replicaSet|directConnection|tls|ssl|serverVersion|application_name)=[\w.-]+)+)?$/i;

/** Reading one takes the square of its length. */
const LONGEST_CONNECTION = 2048;

/** `postgresql://user:…@component:5432/db`, with the password and the host both already the copy's. */
function isConnection(text: CopyText): boolean {
  const passwords = holesOf(text).filter((h) => h.put === 'variable');
  const flat = flatten(text);
  if (flat.length > LONGEST_CONNECTION) return false;
  const match =
    /^[a-z][a-z0-9+.-]*:\/\/([\w.-]*:\$\{HOLE\}@)?[a-z0-9.-]*x0own0x[a-z0-9.-]*(?::\d{1,5})?(\/[\w.-]*)?(\?.*)?$/i.exec(
      flat,
    );
  if (!match || passwords.length > 1) return false;
  const [, login, path = '', settings = ''] = match;
  return (
    URL_SETTINGS.test(settings) && (!!login || /^(?:\/\d{0,3})?$/.test(path))
  );
}

const PLAIN_REFERENCE =
  /\{\{\s*(?:components\.([^.\s}]+)\.|self\.)?env\.(\w+)\s*\}\}/g;

/** Written by the catalog for everybody to read, so not a secret of this installation. */
function fromDefinition(
  owners: VariableOwner[],
  owner: VariableOwner,
  v: OpenVariable,
  text: CopyText,
): boolean {
  if (!owner.publicDefinition || v.declared?.value === undefined) return false;
  const template = v.declared.value.replace(
    PLAIN_REFERENCE,
    (reference, part: string | undefined, name: string) => {
      const from = part
        ? owners.find((o) => o.install === owner.install && o.part === part)
        : owner;
      const read = from?.variables.find((o) => o.name === name);
      return read && !read.secret && read.value !== null
        ? read.value
        : reference;
    },
  );
  return wordsOf(text).every((word) => template.includes(word));
}

/** A short password is no name to look for, but next to its own host it is plain which one it is. */
function placePasswords(
  value: string,
  names: SourceNames,
  known: KnownSecret[],
  compile: (text: string) => CopyText,
): CopyText {
  const pieces: Array<string | Hole> = [];
  let at = 0;
  for (const m of value.matchAll(URL_WITH_LOGIN)) {
    const [, scheme, user, password, host] = m;
    const found = nameIn(host.split(/[.:]/)[0], names);
    if (found?.of !== 'app') continue;
    const owned = known.find(
      (k) =>
        k.app === found.app.id &&
        (k.value === password || encodeURIComponent(k.value) === password),
    );
    if (!owned || isStrong(owned.value)) continue;
    const start = m.index + scheme.length + user.length + 1;
    pieces.push(value.slice(at, start), {
      put: 'variable',
      app: owned.app,
      variable: owned.variable,
      ...(owned.value === password ? {} : { encoded: true as const }),
    });
    at = start + password.length;
  }
  if (at === 0) return compile(value);
  pieces.push(value.slice(at));
  const out = pieces.flatMap((p) => {
    if (typeof p !== 'string') return [p];
    const text = compile(p);
    return typeof text === 'string' ? [text] : text.$text;
  });
  return { $text: out };
}

/**
 * Turns the variables of a stack into what each is in a copy. A value either
 * follows from the copy's own names and secrets, is drawn anew, or stays with
 * the source: then only where it is gets written down.
 */
export function copyVariables(
  owners: VariableOwner[],
  names: SourceNames,
): { variables: Map<string, CopyVariable[]>; secrets: KnownSecret[] } {
  const known: KnownSecret[] = [];
  const settled = new Map<OpenVariable, CopyVariable>();
  const published = new Map<string, CopyText>();
  const learn = (app: string, v: OpenVariable) => {
    if (v.value) known.push({ app, variable: v.name, value: v.value });
  };
  const base = (v: OpenVariable) => ({
    name: v.name,
    secret: v.secret,
    ...(v.source ? { source: v.source } : {}),
  });

  for (const owner of owners) {
    for (const v of owner.variables) {
      const drawn =
        declaredRule(v.declared) ?? (v.generated ? drawnLike(v.value) : null);
      if (!drawn || v.externalSecretRef) continue;
      settled.set(v, { ...base(v), secret: true, draws: drawn });
      learn(owner.id, v);
    }
  }

  const held = (
    owner: VariableOwner,
    v: OpenVariable,
    why: HeldBack,
    shut?: CopyVariable['original']['shut'],
  ): CopyVariable => {
    if (why === 'secret' || why === 'chosen') learn(owner.id, v);
    return {
      ...base(v),
      secret: v.secret || (why !== 'address' && why !== 'waiting'),
      original: {
        applicationId: owner.id,
        variable: v.name,
        why,
        ...(shut ? { shut } : {}),
      },
    };
  };
  const decide = (owner: VariableOwner, v: OpenVariable): CopyVariable => {
    if (v.pending) return held(owner, v, 'waiting');
    if (v.externalSecretRef) return linkedTo(owner, v);
    // Set on the source while it was brought back from a backup or followed another
    // database: the copy starts from nothing, not from the source's own backups.
    if (v.name.startsWith('FLUI_') && v.declared?.value === '') {
      return { ...base(v), text: '' };
    }
    if (v.value === null) return held(owner, v, 'secret', 'sealed');
    if (v.value === '') return { ...base(v), text: '' };

    if (v.secret && published.has(v.value)) {
      return { ...base(v), text: published.get(v.value) };
    }
    const same = known.find(
      (k) => k.value === v.value && (v.secret || isStrong(k.value)),
    );
    const text: CopyText = same
      ? { $text: [{ put: 'variable', app: same.app, variable: same.variable }] }
      : textOf(v);
    const everybodys = !!same || fromDefinition(owners, owner, v, text);
    if (!everybodys) {
      const derived = holesOf(text).length > 0 && isDerived(text);
      const risky = v.secret
        ? !derived
        : hasLiteralSecret(text) || (looksHeld(v.name, v.value) && !derived);
      if (risky) return held(owner, v, 'secret');
      if (pointsOutside(v.name, text)) return held(owner, v, 'address');
    }
    const carries = holesOf(text).some((h) => h.put === 'variable');
    return {
      ...base(v),
      secret: v.secret || carries,
      text,
      ...(!everybodys && keepsWords(text) ? { asIs: true as const } : {}),
    };
  };
  const textOf = (v: OpenVariable): CopyText =>
    placePasswords(v.value, names, known, (part) =>
      compileText(part, names, known),
    );
  const linkedTo = (owner: VariableOwner, v: OpenVariable): CopyVariable => {
    const { secretName, key } = v.externalSecretRef;
    const found = nameIn(secretName, names);
    if (found?.of === 'app' && !found.before) {
      return {
        ...base(v),
        linked: { app: found.app.id, after: found.after, key },
      };
    }
    const shared = nameIn(secretName, { apps: names.shared, installs: [] });
    return shared
      ? held(owner, v, 'shared')
      : held(owner, v, 'secret', 'elsewhere');
  };

  // What others may repeat comes first, whatever the order of the components.
  const each = (work: (owner: VariableOwner, v: OpenVariable) => void) => {
    for (const owner of owners) {
      for (const v of owner.variables) if (!settled.has(v)) work(owner, v);
    }
  };
  each((owner, v) => {
    const asked = v.declared?.valueFrom;
    if (!v.value || !asked || !('userInput' in asked)) return;
    if (asked.userInput.sensitive) settled.set(v, held(owner, v, 'chosen'));
  });
  each((owner, v) => {
    if (!v.value || !v.secret || v.externalSecretRef) return;
    const text = textOf(v);
    if (fromDefinition(owners, owner, v, text)) published.set(v.value, text);
  });
  each((owner, v) => settled.set(v, decide(owner, v)));
  return {
    variables: new Map(
      owners.map((o) => [o.id, o.variables.map((v) => settled.get(v)!)]),
    ),
    secrets: known,
  };
}

/** Whether anything is left of what the source wrote, besides how an address is put together. */
function keepsWords(text: CopyText): boolean {
  if (typeof text === 'string') return true;
  return (
    !isConnection(text) &&
    wordsOf(text).some((word) =>
      /[a-z0-9]{3}/i.test(
        word
          .replace(/[a-z][a-z0-9+.-]{0,30}:\/\//gi, '')
          .replaceAll('svc.cluster.local', '')
          .replace(/(?:^-|\.)svc\b/g, ''),
      ),
    )
  );
}

/** Nothing is left in it but the copy's own names and secrets, and how they are put together. */
function isDerived(text: CopyText): boolean {
  return (
    isConnection(text) ||
    wordsOf(text).every((word) => /^[\s:,;/@.-]*(?:\d{1,5})?$/.test(word))
  );
}
