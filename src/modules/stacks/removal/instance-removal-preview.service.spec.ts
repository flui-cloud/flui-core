jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { MemoryRepository } from '../../sandbox/testing/memory-repository';
import { InstanceRemovalPreviewService } from './instance-removal-preview.service';

const GI = 1024 ** 3;
const claim = (name: string) => ({
  namespace: 'i-shop',
  name,
  requestedBytes: GI,
});

function build(answers: Record<string, object>) {
  const app = (id: string, more: object = {}) => ({
    id,
    name: id,
    componentName: id,
    kind: 'APPLICATION',
    stackInstanceId: 'i1',
    labels: {},
    metadata: {},
    deletedAt: null,
    ...more,
  });
  const preview = jest.fn(async (id: string) => ({
    volumes: [],
    volumesKnown: true,
    ...answers[id],
  }));
  const service = new InstanceRemovalPreviewService(
    new MemoryRepository([
      app('web'),
      app('orders', {
        kind: 'DATABASE',
        labels: { 'flui.cloud/db-engine': 'postgresql' },
        metadata: { catalogInstallId: 'in1' },
      }),
      app('permanent', { stackInstanceId: null }),
    ]) as never,
    { preview } as never,
  );
  return { service, preview };
}

describe('what removing an instance takes away', () => {
  it('names the databases whose data goes, and counts a volume once', async () => {
    const { service, preview } = build({
      web: { volumes: [claim('data')] },
      orders: { volumes: [claim('data'), claim('pg')], backupNote: 'Kept.' },
    });
    const found = await service.preview({ id: 'i1' });
    expect(found).toMatchObject({
      applications: [{ name: 'web' }, { name: 'orders' }],
      databases: [{ name: 'orders', engine: 'postgresql' }],
      volumesKnown: true,
      totalBytes: 2 * GI,
      notes: ['Kept.'],
    });
    expect(found.volumes).toHaveLength(2);
    expect(found.dataWarning).toMatch(/"orders".*2 volumes.*cannot be undone/);
    expect(preview.mock.calls).toEqual([
      ['web', []],
      ['orders', []],
    ]);
  });

  it('says so when the storage could not be read', async () => {
    const { service } = build({
      web: { volumesKnown: false, note: 'Not reachable.' },
    });
    expect(await service.preview({ id: 'i1' })).toMatchObject({
      volumesKnown: false,
      notes: ['Not reachable.'],
      dataWarning: expect.stringContaining('"orders"'),
    });
  });
});
