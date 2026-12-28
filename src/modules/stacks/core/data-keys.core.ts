/* eslint-disable sonarjs/regex-complexity --
   A form that is recognised is one expression, so what it lets through can be
   read in one place; the specs try each of them. */
import { COMPONENT_DATA_FACTS } from '../../data-capabilities/component-facts';
import { engineOf } from '../data/step-scripts.core';
import type { CopyAnswers } from './copy-remap.core';
import type { CopyVariable } from './copy-variables.core';
import type { SnapshotComponent, StackSnapshot } from './stack-snapshot.core';

/** What is done with a key some of the copied data can only be read with. */
export const DATA_KEY_USES = ['new', 'reencrypt', 'original'] as const;
export type DataKeyUse = (typeof DATA_KEY_USES)[number];

export interface DataKey {
  applicationId: string;
  component: string;
  variable: string;
  /** Flui knows it of this application; otherwise its name says so. */
  known: boolean;
}

/** `FIELD_ENCRYPTION_KEY`, `FERNET_KEYS`, `LITELLM_SALT_KEY`, and not `PASSWORD_SALT_ROUNDS`. */
const ENCRYPTS =
  /(?:^|_)(?:(?:EN|DE)?CRYPT(?:ION|O)?|CIPHER|FERNET|AES|MASTER_?KEY|SALT_KEY)(?:_(?:SECRET|KEYS?|SEED|PASSPHRASE|V?\d+))*$/i;

/** `APP_KEY` or `DJANGO_SECRET_KEY`: what the framework of an application encrypts with, and not `STRIPE_SECRET_KEY`. */
const OF_FRAMEWORK =
  /^(?:APP_KEY|(?:APP_|DJANGO_|FLASK_|RAILS_)?SECRET_KEY(?:_BASE)?)$/i;

export const mayEncrypt = (name: string): boolean =>
  ENCRYPTS.test(name) || OF_FRAMEWORK.test(name);

const isSecret = (v: CopyVariable): boolean =>
  !!v.draws || (!!v.original && v.original.why !== 'address');

/** With the keys that are taken along as what they are: answers that name the value of the original. */
export function withOriginals(
  answers: CopyAnswers,
  keys: Array<{ component: string; variable: string; use: DataKeyUse }> = [],
): CopyAnswers {
  const all = { ...answers };
  for (const { component, variable, use } of keys) {
    if (use !== 'original') continue;
    all[component] = { ...all[component], [variable]: { use: 'source' } };
  }
  return all;
}

const isDatabase = ({ configuration, image }: SnapshotComponent): boolean => {
  const { labels } = configuration as Parameters<typeof engineOf>[0];
  return !!engineOf({ labels, imageRef: image.ref });
};

export const factsOf = (
  { install, part }: Pick<SnapshotComponent, 'install' | 'part'>,
  { installs }: Pick<StackSnapshot, 'installs'>,
) => {
  const slug = installs.find((i) => i.id === install)?.definition.slug;
  if (!slug) return undefined;
  return (
    COMPONENT_DATA_FACTS[part ? `${slug}/${part}` : slug] ??
    COMPONENT_DATA_FACTS[slug]
  );
};

/**
 * The variables that hold a key of the data, and not one of the application's
 * logins. Those of a database itself are left out: what is copied out of it is
 * not written with them.
 */
export function dataKeysOf(
  snapshot: Pick<StackSnapshot, 'components' | 'installs'>,
): DataKey[] {
  return snapshot.components.flatMap((component) => {
    if (isDatabase(component)) return [];
    const known = factsOf(component, snapshot)?.dataKeys ?? [];
    return component.variables
      .filter(
        (v) => isSecret(v) && (known.includes(v.name) || mayEncrypt(v.name)),
      )
      .map((v) => ({
        applicationId: component.applicationId,
        component: component.label,
        variable: v.name,
        known: known.includes(v.name),
      }));
  });
}

/**
 * The other secrets the copy has a new one of. By their name they are logins or
 * signatures, but only whoever wrote the application knows that for sure.
 */
export function otherNewSecretsOf(
  snapshot: Pick<StackSnapshot, 'components' | 'installs'>,
): Array<{ component: string; variable: string }> {
  const keys = dataKeysOf(snapshot);
  return snapshot.components
    .filter((component) => !isDatabase(component))
    .flatMap(({ applicationId, label, variables }) =>
      variables
        .filter(
          (v) =>
            v.draws &&
            !keys.some(
              (k) => k.applicationId === applicationId && k.variable === v.name,
            ),
        )
        .map((v) => ({ component: label, variable: v.name })),
    );
}
