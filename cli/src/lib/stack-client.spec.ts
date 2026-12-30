jest.mock('chalk', () => ({ __esModule: true, default: {} }));

import { ApiClient, ApiError } from './api-client';
import { ProjectClient } from './project-client';
import { StackClient } from './stack-client';

const failing = (message: string, status: number) => {
  const fail = async () => {
    throw new ApiError(message, status);
  };
  const api = { get: fail, post: fail, put: fail, patch: fail, delete: fail };
  return new StackClient(api as unknown as ApiClient, {} as ProjectClient);
};
const CALLS: Array<[string, (c: StackClient) => Promise<unknown>]> = [
  ['list', (c) => c.list('p')],
  ['get', (c) => c.get('p', 's')],
  ['create', (c) => c.create('p', { name: 'x', components: [] })],
  ['rename', (c) => c.rename('p', 's', 'x')],
  ['setComponents', (c) => c.setComponents('p', 's', { components: [] })],
  ['dissolve', (c) => c.dissolve('p', 's')],
  ['suggest', (c) => c.suggest('p', 'a')],
  ['export', (c) => c.export('p', 's')],
  ['import', (c) => c.import('p', { manifest: '', clusterId: 'c' })],
];

describe('an installation without stacks', () => {
  it.each(CALLS)(
    'is named by %s instead of a missing route',
    async (_n, call) => {
      await expect(
        call(failing('Cannot GET /api/v1/projects/p/stacks', 404)),
      ).rejects.toThrow(
        'This version of Flui has no stacks. Update it to use them.',
      );
    },
  );

  it('is not what a stack or a project that is not there means', async () => {
    const client = failing('Stack not found in this project', 404);
    await expect(client.get('p', 's')).rejects.toThrow(
      'Stack not found in this project',
    );
  });
});
