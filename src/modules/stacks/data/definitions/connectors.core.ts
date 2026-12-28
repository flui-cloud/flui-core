import { pointsOutside } from '../../core/copy-outside.core';
import { looksHeld } from '../../core/copy-secrets.core';
import {
  Hole,
  KnownSecret,
  compileText,
  holesOf,
  isStrong,
  renderText,
} from '../../core/copy-text.core';
import type { SourceNames } from '../../core/source-names.core';
import { isKnownSetting, sayable } from './connector-settings.core';
import { isTellable } from './definitions.core';

export interface SourceConnector {
  name: string;
  config: Record<string, string>;
}

/** The copy, as far as a connector has to know it. */
export interface ConnectorPlace {
  code: string;
  names: SourceNames;
  secrets: KnownSecret[];
  /** The copy's own name or address for one of the original. */
  fill: (hole: Hole) => string | null;
  /** How to sign in to the copy of a PostgreSQL; null for anything else. */
  signIn: (applicationId: string) => { user: string; password: string } | null;
  /** The variables the Debezium of the copy has, with their values. */
  variables: ReadonlyMap<string, string>;
}

export type MadeConnector =
  | {
      name: string;
      config: Record<string, string>;
      /** The application of the original whose copy it reads. */
      reads: string;
      /** Settings it goes without, by as much of their names as can be said. */
      missing: string[];
    }
  | { refused: string };

/** The only one Flui was seen to make again. */
const POSTGRES = 'io.debezium.connector.postgresql.PostgresConnector';
const HOST = 'database.hostname';
const SET_HERE = new Set(['name', HOST, 'database.user', 'database.password']);
/** A value Kafka reads elsewhere. `${routedByValue}`, without a colon, is only text. */
const readsElsewhere = (value: string): boolean =>
  value
    .split('}')
    .slice(0, -1)
    .some((part) => {
      const start = part.indexOf('${');
      return start >= 0 && part.includes(':', start);
    });
const READS_VARIABLE = /^\$\{env:([^}:]+)\}$/;

const slotName = (name: string, code: string): string => {
  const plain = name.toLowerCase().replace(/[^a-z0-9_]/g, '_');
  return `${plain.slice(0, 62 - code.length)}_${code}`;
};

/**
 * A connector of the original as the copy has it: it reads the database of the
 * copy, signs in to it as the copy does, and shares no name with the original.
 * One Flui cannot say that of is not made at all.
 */
export function connectorFor(
  { name, config }: SourceConnector,
  place: ConnectorPlace,
): MadeConnector {
  if (config['connector.class'] !== POSTGRES) {
    return { refused: 'Flui makes again only those that read a PostgreSQL.' };
  }
  const { code, names, secrets, fill, signIn, variables } = place;
  const strong = secrets.map((s) => s.value).filter(isStrong);
  const host = compileText(config[HOST] ?? '', names);
  const [target, ...others] = holesOf(host).filter((h) => h.put === 'slug');
  const own = target?.put === 'slug' && !others.length && signIn(target.app);
  const address = own && renderText(host, fill);
  if (!own || !address || pointsOutside('HOST', host)) {
    return { refused: 'It reads a database that is not in the copy.' };
  }

  const made: Record<string, string> = {};
  const missing = new Set<string>();
  const leave = (key: string) =>
    missing.add(isTellable(key, strong) ? sayable(key) : '…');
  for (const [key, given] of Object.entries(config)) {
    if (SET_HERE.has(key) || given === null || given === undefined) continue;
    const value = String(given);
    if (!isKnownSetting(key, value)) {
      leave(key);
      continue;
    }
    if (readsElsewhere(value)) {
      if (variables.has(READS_VARIABLE.exec(value)?.[1])) made[key] = value;
      else leave(key);
      continue;
    }
    const text = compileText(value, names, secrets);
    if (
      // What it is called says nothing here: `event.key` names a column.
      looksHeld('setting', value) ||
      !isTellable({ [key]: value }, strong) ||
      holesOf(text).some((h) => h.put === 'variable')
    ) {
      leave(key);
      continue;
    }
    const written = renderText(text, fill);
    const shared = holesOf(text).some((h) => h.put === 'shared');
    if (
      written === null ||
      shared ||
      pointsOutside(key.replace(/[^a-z0-9]+/gi, '_'), text)
    ) {
      return { refused: `Its "${sayable(key)}" leads out of the copy.` };
    }
    made[key] = written;
  }

  const held = [...variables].find(([, v]) => v === own.password);
  Object.assign(made, {
    [HOST]: address,
    'database.user': own.user,
    'database.password': held ? `\${env:${held[0]}}` : own.password,
  });
  made['slot.name'] = slotName(made['slot.name'] ?? 'debezium', code);
  // One that nobody but a person makes is in the copied database under the name it had.
  if (made['publication.autocreate.mode'] !== 'disabled') {
    made['publication.name'] = slotName(
      made['publication.name'] ?? 'dbz_publication',
      code,
    );
  }
  return {
    name: `${name}-${code}`,
    config: made,
    reads: target.app,
    missing: [...missing],
  };
}
