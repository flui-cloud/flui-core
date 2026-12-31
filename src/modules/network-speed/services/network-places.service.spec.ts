jest.mock('@kubernetes/client-node', () => ({}));

import { ClusterStatus } from '../../infrastructure/clusters/entities/cluster.entity';
import { CLUSTERS_SCOPE, NetworkPlacesService } from './network-places.service';
import { sourcesOf } from './network-probe.service';

const cluster = (id: string, more: object = {}) => ({
  id,
  name: id,
  provider: 'hetzner',
  region: 'nbg1',
  status: ClusterStatus.READY,
  masterIpAddress: '203.0.113.9',
  kubeconfigEncrypted: 'sealed',
  metadata: null,
  ...more,
});

function setup(clusters: object[]) {
  const listNodes = jest.fn(async () => []);
  const places = new NetworkPlacesService(
    { find: async () => clusters, findOne: async () => clusters[0] } as never,
    { listNodes } as never,
    { decrypt: () => 'kubeconfig' } as never,
  );
  return { places, listNodes };
}

describe('the places between which Flui measures', () => {
  it('reaches a cluster where its applications are reached', async () => {
    const { places } = setup([
      cluster('one', { masterIpAddress: '88.0.0.1' }),
      cluster('many', {
        metadata: { ingressAddresses: { addresses: ['88.0.0.7'] } },
      }),
      cluster('hidden', { masterIpAddress: '10.0.0.4' }),
    ]);
    const read = await places.read(CLUSTERS_SCOPE);
    expect(read.places.map((p) => [p.id, p.address])).toEqual([
      ['hidden', null],
      ['one', '88.0.0.1'],
      ['many', '88.0.0.7'],
    ]);
  });

  it('measures from the cluster nobody reaches towards the others', async () => {
    const { places } = setup([
      cluster('one', { masterIpAddress: '88.0.0.1' }),
      cluster('hidden', { masterIpAddress: '10.0.0.4' }),
    ]);
    const read = await places.read(CLUSTERS_SCOPE);
    expect(
      sourcesOf(read.places).map(({ place, others }) => [
        place.id,
        others.map((other) => other.id),
      ]),
    ).toEqual([['hidden', ['one']]]);
  });

  it('leaves the room to the clusters that are running', async () => {
    const stopped = Array.from({ length: 6 }, (_, i) =>
      cluster(`off-${i}`, {
        status: ClusterStatus.STOPPED,
        masterIpAddress: '88.0.0.1',
      }),
    );
    const { places } = setup([...stopped, cluster('on')]);
    const read = await places.read(CLUSTERS_SCOPE);
    expect(read.places[0]).toMatchObject({ id: 'on', running: true });
    expect(read.places[1]).toMatchObject({ running: false, address: null });
    expect(read.left).toBe(1);
  });

  it('does not ask a stopped cluster for its servers', async () => {
    const { places, listNodes } = setup([
      cluster('off', { status: ClusterStatus.STOPPED }),
    ]);
    expect(await places.read('off')).toEqual({ places: [], left: 0 });
    expect(listNodes).not.toHaveBeenCalled();
  });
});
