/**
 * Files earlier releases installed on the control master and later ones
 * dropped. K3s keeps what a file created after the file is gone, so each one
 * names its resources, and both go together.
 *
 * Only what is listed here is ever removed: any other file a release does not
 * ship stays where it is.
 */
export interface RetiredResource {
  kind: string;
  name: string;
  namespace: string;
}

const inControl = (kind: string, name: string): RetiredResource => ({
  kind,
  name,
  namespace: 'flui-control',
});

const RETIRED: ReadonlyMap<string, readonly RetiredResource[]> = new Map([
  ['07-grafana-datasources.yaml', [inControl('ConfigMap', 'grafana-config')]],
  [
    '08-grafana.yaml',
    [
      inControl('Deployment', 'grafana'),
      inControl('Service', 'grafana'),
      inControl('Secret', 'grafana-admin'),
    ],
  ],
]);

export const RETIRED_MANIFESTS: readonly string[] = [...RETIRED.keys()];

export const retiredResourcesOf = (file: string): readonly RetiredResource[] =>
  RETIRED.get(file) ?? [];

/**
 * Whether a file on the master is to be removed: a control cluster's, held
 * there, and absent from a release whose index says what it ships.
 */
export function isRetired(input: {
  name: string;
  held: boolean;
  shipped: boolean;
  indexed: boolean;
  clusterType: 'control' | 'workload';
}): boolean {
  return (
    input.clusterType === 'control' &&
    input.indexed &&
    input.held &&
    !input.shipped &&
    RETIRED.has(input.name)
  );
}
