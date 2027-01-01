import { WorldApp, worldApp, CONTROL } from './sandbox-world-topology-apps';

type Platform = [
  namespace: NonNullable<WorldApp['namespace']>,
  slug: string,
  name: string,
  category: WorldApp['category'],
  workload: WorldApp['workload'],
  exposure: WorldApp['exposure'],
  size: [ramMb: number, cpuM: number],
  on: Record<string, number>,
  port?: number,
];

const platform = (...row: Platform): WorldApp => {
  const [namespace, slug, name, category, workload, exposure, size, on, port] =
    row;
  return worldApp(
    CONTROL,
    undefined,
    slug,
    name,
    category,
    workload,
    exposure,
    size,
    on,
    { system: true, namespace, ...(port ? { port } : {}) },
  );
};

const NODE = { 'flui-control-1': 1 };

/**
 * The control cluster: what Flui runs for itself, named and placed as its own
 * manifests install it. Only what carries Flui's label, the way the real map
 * reads a cluster; the ingress, DNS and certificate machinery stays off it.
 */
export const WORLD_APPS_CONTROL: WorldApp[] = [
  platform(
    'flui-system',
    'flui-api',
    'Flui API',
    'infra',
    'deployment',
    'public',
    [256, 250],
    NODE,
    3000,
  ),
  platform(
    'flui-system',
    'flui-web',
    'Flui Web',
    'infra',
    'deployment',
    'public',
    [32, 25],
    NODE,
    80,
  ),
  platform(
    'flui-system',
    'postgres',
    'PostgreSQL',
    'database',
    'statefulset',
    'cluster',
    [256, 250],
    NODE,
    5432,
  ),
  platform(
    'flui-system',
    'redis',
    'Redis',
    'cache',
    'deployment',
    'cluster',
    [16, 25],
    NODE,
    6379,
  ),
  platform(
    'flui-system',
    'zitadel',
    'Zitadel',
    'infra',
    'deployment',
    'public',
    [256, 100],
    NODE,
    8080,
  ),
  platform(
    'flui-control',
    'vmsingle',
    'VictoriaMetrics',
    'infra',
    'deployment',
    'cluster',
    [128, 50],
    NODE,
    8428,
  ),
  platform(
    'flui-control',
    'vmagent',
    'vmagent',
    'infra',
    'deployment',
    'cluster',
    [32, 20],
    NODE,
    8429,
  ),
  platform(
    'flui-control',
    'vmalert',
    'vmalert',
    'infra',
    'deployment',
    'cluster',
    [32, 20],
    NODE,
    8880,
  ),
  platform(
    'flui-control',
    'alertmanager',
    'Alertmanager',
    'monitoring',
    'deployment',
    'cluster',
    [32, 10],
    NODE,
    9093,
  ),
  platform(
    'flui-control',
    'loki',
    'Loki',
    'monitoring',
    'deployment',
    'cluster',
    [128, 50],
    NODE,
    3100,
  ),
  platform(
    'flui-control',
    'kube-state-metrics',
    'kube-state-metrics',
    'infra',
    'deployment',
    'cluster',
    [32, 10],
    NODE,
    8080,
  ),
];
