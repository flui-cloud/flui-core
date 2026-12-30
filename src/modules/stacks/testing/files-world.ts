import type { ApplicationEntity } from '../../applications/entities/application.entity';
import { COMPONENT_DATA_FACTS } from '../../data-capabilities/component-facts';
import type { dataWorld } from './data-world';
import { type copyWorld, seal } from './stack-copy-world';

/** Where an application of the original is told its database is, by a secret of the cluster. */
export const LINKED = 'postgresql://shop:l1nked%2Fpassw0rd@shared-db/shop';
const HANDED = 'webhook-token-1';
const WITH_FILES = 'umami/umami';
const KNOWN = { ...COMPONENT_DATA_FACTS[WITH_FILES] };

/** Gives Umami, in the world of a copy, files of its own beside its database. */
export function withFiles({ tables }: ReturnType<typeof copyWorld>): void {
  const app = tables.apps.find((a) => a.componentName === 'umami-umami');
  app.labels = { ...app.labels, 'flui.cloud/catalog-app': 'umami' };
  app.volumes = [
    { name: 'files', mountPath: '/data/files', size: '10Gi' },
    { name: 'more', mountPath: '/data/more', size: '1Gi' },
  ] as never;
  COMPONENT_DATA_FACTS[WITH_FILES].store = 'files';
}

/** The same volumes on an application nobody said anything about. */
export function withUnknownFiles(world: ReturnType<typeof copyWorld>): void {
  withFiles(world);
  delete COMPONENT_DATA_FACTS[WITH_FILES].store;
}

export function connectsByFile(): void {
  COMPONENT_DATA_FACTS[WITH_FILES].connection = {
    file: 'config/config.php',
    variables: { NC_url: 'DATABASE_URL' },
  };
}

/** Its database says where it answers, and `EXTRA` wins over that. */
const LINKS = 'links written in its pages still lead to the original.';

export function saysItsAddress(): void {
  COMPONENT_DATA_FACTS[WITH_FILES].copied = LINKS;
  COMPONENT_DATA_FACTS[WITH_FILES].address = {
    variable: 'EXTRA',
    settings: ['HOME', 'SITE'],
    write: (setting, url) => `${setting}=${url};`,
    isIn: (setting, text) => text.includes(`${setting}=`),
  };
}

export function asKnown(): void {
  const facts = COMPONENT_DATA_FACTS[WITH_FILES];
  delete facts.store;
  delete facts.connection;
  delete facts.address;
  delete facts.copied;
  Object.assign(facts, KNOWN);
}

/** Every password of the original is one Flui can read, so its files can be searched for all of them. */
export function passwordsKnown(
  cluster: ReturnType<typeof dataWorld>,
  apps: ApplicationEntity[],
): void {
  for (const { env, k8sNamespace: namespace } of apps) {
    for (const v of env ?? []) {
      if (v.externalSecretRef) {
        const { secretName: name, key } = v.externalSecretRef;
        cluster.objects.set(`Secret/${name}`, {
          kind: 'Secret',
          metadata: { name, namespace },
          data: { [key]: Buffer.from(LINKED).toString('base64') },
        });
      }
      if (v.pending) Object.assign(v, { value: seal(HANDED), pending: false });
    }
  }
}

/** What runs of the original, and what it answers when it is looked at. */
export function originalRuns(
  cluster: ReturnType<typeof dataWorld>,
  apps: ApplicationEntity[],
): void {
  for (const app of apps) cluster.volumeOf(app);
  cluster.original.on = 'n7';
  cluster.original.says += [
    '',
    'FLUI_COPY_FILES=3',
    'FLUI_COPY_MOST=1000000',
  ].join('\n');
}
