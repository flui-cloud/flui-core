import { ApplicationEnvVar } from '../interfaces/source-config.interface';

interface KeyRef {
  name?: string;
  key?: string;
}

export interface ContainerEnv {
  name: string;
  value?: string;
  valueFrom?: {
    configMapKeyRef?: KeyRef | null;
    secretKeyRef?: KeyRef | null;
  } | null;
}

interface Container {
  name: string;
  env?: ContainerEnv[];
}

interface RunningWorkload {
  metadata?: { labels?: Record<string, string> };
  spec?: { template?: { spec?: { containers?: Container[] } } };
}

function wantedRef(
  slug: string,
  e: ApplicationEnvVar,
): NonNullable<ContainerEnv['valueFrom']> {
  if (e.externalSecretRef) {
    const { secretName, key } = e.externalSecretRef;
    return { secretKeyRef: { name: secretName, key } };
  }
  return e.secret
    ? { secretKeyRef: { name: `${slug}-secret`, key: e.name } }
    : { configMapKeyRef: { name: `${slug}-config`, key: e.name } };
}

const refOf = ({ valueFrom }: ContainerEnv): string => {
  const { configMapKeyRef: plain, secretKeyRef: secret } = valueFrom ?? {};
  if (secret) return keyHeld('Secret', secret.name, secret.key);
  return plain ? keyHeld('ConfigMap', plain.name, plain.key) : '';
};

export const keyHeld = (
  kind: 'ConfigMap' | 'Secret',
  name: string,
  key: string,
): string => `${kind}/${name}/${key}`;

/** The objects the saved variables of an application are read from. */
export function envSourcesOf(
  slug: string,
  wanted: ApplicationEnvVar[],
): { kind: 'ConfigMap' | 'Secret'; name: string }[] {
  const secrets = wanted.flatMap((e) => e.externalSecretRef?.secretName ?? []);
  return [
    { kind: 'ConfigMap', name: `${slug}-config` },
    ...[...new Set([`${slug}-secret`, ...secrets])].map((name) => ({
      kind: 'Secret' as const,
      name,
    })),
  ];
}

/**
 * The containers a restart must start instead of the running ones, or null when
 * the running ones already read every saved variable. Each variable is a
 * reference to one key: a new one reaches the container only if it is added
 * here, and one whose key is not in the cluster would keep the container from
 * starting. `held` are the keys that are there, see {@link keyHeld}: a variable
 * saved but not deployed yet has none, and waits for its deploy.
 */
export function containersToRestart(
  app: { id: string; slug: string },
  wanted: ApplicationEnvVar[],
  workload: RunningWorkload | null | undefined,
  held: ReadonlySet<string>,
): Container[] | null {
  if (workload?.metadata?.labels?.['flui-app-id'] !== app.id) return null;
  const containers = workload.spec?.template?.spec?.containers ?? [];
  const main = containers.find((c) => c.name === app.slug);
  if (!main) return null;

  const saved = new Map(
    wanted
      .map(
        (e): ContainerEnv => ({
          name: e.name,
          valueFrom: wantedRef(app.slug, e),
        }),
      )
      .filter((e) => held.has(refOf(e)))
      .map((e) => [e.name, e]),
  );
  const own = new Set([`${app.slug}-config`, `${app.slug}-secret`]);
  const isGone = (e: ContainerEnv): boolean => {
    const ref = e.valueFrom?.configMapKeyRef ?? e.valueFrom?.secretKeyRef;
    return (
      !saved.has(e.name) &&
      ref?.key === e.name &&
      own.has(ref.name ?? '') &&
      !held.has(refOf(e))
    );
  };

  const running = main.env ?? [];
  const env = running
    .filter((e) => !isGone(e))
    .map((e) => (e.valueFrom && saved.get(e.name)) || e);
  const present = new Set(env.map((e) => e.name));
  env.push(...[...saved.values()].filter((e) => !present.has(e.name)));

  const isSame =
    env.length === running.length &&
    env.every((e, i) => refOf(e) === refOf(running[i]));
  if (isSame) return null;
  return containers.map((c) => (c === main ? { ...c, env } : c));
}
