import { BadRequestException } from '@nestjs/common';
import { ConnectionField } from '../module-host/contract.generated';

/** How the name of every bucket Flui makes for backups starts: a key can be kept to them. */
export const BACKUP_BUCKETS = 'flui-backups-';
export const PROBE_BUCKET = `${BACKUP_BUCKETS}probe-`;

export interface StoragePlace {
  region: string;
  endpoint: string;
}

export interface StorageKeyRegion {
  id: string;
  name: string;
  /** Published price before tax, with its currency; absent when unknown. */
  price?: string;
  /** The account has to turn it on before using it. */
  optIn?: boolean;
}

const PAIR: ConnectionField[] = [
  {
    key: 'accessKey',
    label: 'Access key ID',
    providerLabel: 'Access key ID',
    hint: '',
    secret: false,
    required: true,
    format: 'text',
  },
  {
    key: 'secretKey',
    label: 'Secret key',
    providerLabel: 'Secret key',
    hint: '',
    secret: true,
    required: true,
    format: 'text',
  },
];
const OF_THE_KEY = new Set(PAIR.map(({ key }) => key));

// A setting becomes part of an address: nothing that could change its host.
const SAFE_SETTING = /^[A-Za-z0-9_-]{1,100}$/;

export function keyFields(
  fields: ConnectionField[] = PAIR,
): Array<
  Pick<ConnectionField, 'key' | 'label' | 'hint' | 'secret' | 'required'>
> {
  return fields.map(({ key, label, hint, secret, required }) => ({
    key,
    label,
    hint,
    secret,
    required,
  }));
}

/** The fields asked beside the key pair, checked against the ones there are. */
export function settingsOf(
  fields: ConnectionField[] = PAIR,
  given: Record<string, string> = {},
): Record<string, string> {
  const asked = fields.filter(({ key }) => !OF_THE_KEY.has(key));
  const unknown = Object.keys(given).filter(
    (name) => !asked.some(({ key }) => key === name),
  );
  if (unknown.length) {
    throw new BadRequestException(`Not asked for: ${unknown.join(', ')}.`);
  }
  const settings: Record<string, string> = {};
  for (const { key, label, required } of asked) {
    const value = String(given[key] ?? '').trim();
    if (!value && !required) continue;
    if (!SAFE_SETTING.test(value)) {
      throw new BadRequestException(
        value ? `${label} does not look right.` : `${label} is required.`,
      );
    }
    settings[key] = value;
  }
  return settings;
}

/** Fills the names between braces of an address with the settings. */
export function addressWith(
  template: string,
  settings: Record<string, string> = {},
): string {
  return template.replace(/\{(\w+)\}/g, (name, key) => settings[key] ?? name);
}
