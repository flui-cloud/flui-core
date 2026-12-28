import { recordedAddresses } from './installation-addresses';

describe('the addresses Flui has on record for its servers', () => {
  it('covers every cluster: masters, workers, own servers by name, and what serves the public names', async () => {
    const resolve = jest.fn(async () => ['203.0.113.7']);
    await expect(
      recordedAddresses(
        [
          {
            masterIpAddress: '203.0.113.1',
            masterPrivateIp: '10.0.0.2',
            metadata: {
              ingressAddresses: { addresses: ['203.0.113.1', '203.0.113.9'] },
            },
            nodes: [{ ipAddress: ' 203.0.113.2 ', privateIp: null }],
          },
          {
            masterIpAddress: '192.168.1.4',
            metadata: { byos: { host: 'server.example.org' } },
            nodes: [{ metadata: { byos: { host: '203.0.113.8' } } }],
          },
        ] as never,
        resolve,
      ),
    ).resolves.toEqual([
      '10.0.0.2',
      '192.168.1.4',
      '203.0.113.1',
      '203.0.113.2',
      '203.0.113.7',
      '203.0.113.8',
      '203.0.113.9',
    ]);
    expect(resolve.mock.calls).toEqual([['server.example.org']]);
  });

  it('is empty without clusters', async () => {
    await expect(recordedAddresses([], async () => [])).resolves.toEqual([]);
  });
});
