jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('chalk', () => {
  const same = (text: string) => text;
  const chalk: any = new Proxy(same, { get: () => chalk });
  return { __esModule: true, default: chalk };
});
jest.mock('ora', () => ({ __esModule: true, default: () => ({}) }));
jest.mock('inquirer', () => ({ __esModule: true, default: {} }));

import AppDelete from './delete';

it('prints what goes and what stays when --force skips the question', async () => {
  const printed: string[] = [];
  const log = jest
    .spyOn(console, 'log')
    .mockImplementation((text = '') => void printed.push(String(text)));
  const preview = {
    applications: [],
    volumes: [],
    volumesKnown: true,
    dataWarning: 'This also removes "db" (postgresql).',
    snapshotOffer: [{ serviceName: 'db', block: 'postgresql' }],
    keptNote: '"cache" (redis) stays, because reports uses it too.',
  };
  const go = await Object.create(AppDelete.prototype).confirmDeletion(
    { name: 'shop', slug: 'shop', status: 'running' },
    false,
    false,
    true,
    preview,
  );
  log.mockRestore();
  expect(go).toBe(true);
  expect(printed.join('\n')).toContain('db (postgresql)');
  expect(printed.join('\n')).toContain('reports uses it too');
});
