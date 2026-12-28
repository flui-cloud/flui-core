jest.mock('@kubernetes/client-node', () => ({}));

import { load } from 'js-yaml';
import { assertPlaceableNamespace } from '../applications/utils/reserved-namespace.util';
import { OrphanedClaimsService } from '../infrastructure/clusters/services/orphaned-claims.service';
import { FLUI_NAMESPACE_LABEL } from '../infrastructure/shared/services/kubernetes.service';
import {
  applicationLeftovers,
  copySpaceLeftovers,
  projectLeftovers,
} from '../leftovers/leftovers.core';
import { buildWorkspaceBase, workspaceNamespace } from './workspace-manifests';

interface Made {
  kind: string;
  metadata: {
    name: string;
    namespace?: string;
    labels: Record<string, string>;
    creationTimestamp: string;
  };
}

const ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const LONG_AGO = '2026-01-01T00:00:00Z';
const space = workspaceNamespace(ID);
const made = buildWorkspaceBase({
  id: ID,
  namespace: space,
  uid: 200_001,
  size: 'small',
  filesGb: 10,
  homeGb: 5,
  image: 'example/workspace:1',
  generation: 1,
}).map((text) => {
  const object = load(text) as Made;
  object.metadata.creationTimestamp = LONG_AGO;
  return object;
});
const of = (kind: string) => made.filter((o) => o.kind === kind);

/** A Workspace that is off has volumes no program holds, and no application is behind it. */
describe('a Workspace that is off', () => {
  it('is no leftover: not its space, and nothing in it', () => {
    const live = made.map(({ kind, metadata }) => ({
      kind,
      ...metadata,
      namespace: metadata.namespace ?? '',
      createdAt: metadata.creationTimestamp,
    }));
    const spaces = live.filter(({ kind }) => kind === 'Namespace');
    expect(spaces).toHaveLength(1);
    const now = new Date();
    expect([
      ...applicationLeftovers(live, spaces, new Map(), new Set(), now),
      ...projectLeftovers(spaces, new Set(), new Set(), now),
      ...copySpaceLeftovers(spaces, now),
    ]).toEqual([]);
  });

  it.each([
    ['as its space is', []],
    ['had its space the label of the applications’', [space]],
  ])('keeps its volumes out of the abandoned ones, %s', async (_, listed) => {
    expect(of('PersistentVolumeClaim')).toHaveLength(2);
    expect(of('Namespace')[0].metadata.labels).not.toHaveProperty(
      FLUI_NAMESPACE_LABEL,
    );
    const remove = jest.fn();
    const claims = new OrphanedClaimsService(
      {
        findOne: async () => ({ id: 'c1', kubeconfigEncrypted: 'x' }),
      } as never,
      { find: async () => [] } as never,
      {
        listNamespaces: async () =>
          listed.map((name) => ({ metadata: { name } })),
        listResourcesByLabel: async (_kc: string, kind: string) => of(kind),
        deleteResource: remove,
      } as never,
      { decrypt: (v: string) => v } as never,
    );
    expect((await claims.list('c1')).claims).toEqual([]);
    await expect(claims.remove('c1', space, 'files')).rejects.toMatchObject({
      status: 400,
    });
    expect(remove).not.toHaveBeenCalled();
  });

  it('has no room for an application, so none in it can be in a stack', () => {
    expect(() => assertPlaceableNamespace(space)).toThrow();
  });
});
