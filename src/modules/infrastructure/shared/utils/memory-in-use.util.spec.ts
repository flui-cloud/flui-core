const mockNodeMetrics = jest.fn();
const mockPodMetrics = jest.fn();
jest.mock('@kubernetes/client-node', () => ({
  Metrics: jest.fn().mockImplementation(() => ({
    getNodeMetrics: mockNodeMetrics,
    getPodMetrics: mockPodMetrics,
  })),
}));

import { parseFileCache } from './file-cache.util';
import { readMemoryInUse } from './memory-in-use.util';

const MI = 1024 * 1024;

const row = (labels: Record<string, string>, mi: number) => {
  const all = {
    container: '',
    id: '/x',
    image: '',
    name: '',
    namespace: '',
    pod: '',
    ...labels,
  };
  const text = Object.entries(all)
    .map(([key, value]) => `${key}="${value}"`)
    .join(',');
  return `container_memory_total_active_file_bytes{${text}} ${(mi * MI).toExponential()} 1798295487624`;
};

const figures = (nodeMi: number, dbMi = 0) =>
  [
    '# TYPE container_memory_total_active_file_bytes gauge',
    row({ id: '/' }, nodeMi),
    row({ id: '/system.slice' }, 40),
    row({ namespace: 'shop', pod: 'db' }, dbMi),
    row({ namespace: 'shop', pod: 'db', image: 'pause', name: 'p' }, 1),
    row({ namespace: 'shop', pod: 'db', image: 'pg', container: 'pg' }, dbMi),
    'container_memory_working_set_bytes{id="/"} 1 1',
  ].join('\n');

describe('parseFileCache', () => {
  it('reads the machine and each pod once', () => {
    const cache = parseFileCache(figures(1200, 300));
    expect(cache?.nodeMi).toBe(1200);
    expect([...(cache?.podMi ?? [])]).toEqual([['shop/db', 300]]);
  });

  it('says nothing without the row of the machine', () => {
    expect(parseFileCache('')).toBeNull();
    expect(parseFileCache(row({ namespace: 'a', pod: 'b' }, 3))).toBeNull();
  });
});

describe('readMemoryInUse', () => {
  const read = (text: string | null, used = '2500Mi') => {
    mockNodeMetrics.mockResolvedValue({
      items: [{ metadata: { name: 'a' }, usage: { memory: used } }],
    });
    mockPodMetrics.mockResolvedValue({
      items: [
        {
          metadata: { namespace: 'shop', name: 'db' },
          containers: [{ usage: { memory: '400Mi' } }],
        },
      ],
    });
    const node = {
      metadata: { name: 'a' },
      status: {
        capacity: { memory: '7700Mi' },
        allocatable: { memory: '5000Mi' },
      },
    };
    return readMemoryInUse(
      {
        getKubeClient: () => ({
          coreApi: {
            listNode: async () => ({ items: [node] }),
            listPodForAllNamespaces: async () => ({ items: [] }),
          },
        }),
        makeKubeConfig: () => ({}),
        parseMemory: (value: string) => Number.parseInt(value, 10),
        nodeContainerFigures: async () => text,
      } as never,
      'kubeconfig',
    );
  };

  it('leaves out the files kept in memory, of the machine and of its apps', async () => {
    const seen = await read(figures(1200, 300));
    expect(seen?.nodeUse.get('a')).toBe(1300);
    expect(seen?.podUse.get('shop/db')).toBe(100);
  });

  it('counts the files that do not fit in what the machine sets aside', async () => {
    const seen = await read(figures(4000), '6500Mi');
    expect(seen?.nodeUse.get('a')).toBe(6500 - 2700);
  });

  it('keeps the reported use when the machine does not say', async () => {
    const seen = await read(null);
    expect(seen?.nodeUse.get('a')).toBe(2500);
    expect(seen?.podUse.get('shop/db')).toBe(400);
  });
});
