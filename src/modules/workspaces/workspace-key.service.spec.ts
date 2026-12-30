import { WorkspaceKeyService } from './workspace-key.service';

jest.mock('@kubernetes/client-node', () => ({}));

const UNTIL = new Date('2030-01-01T00:00:00Z');

it('makes a revoked key again with the limits the old one had', async () => {
  const generateApiKey = jest.fn(async (..._: unknown[]) => ({
    entity: { id: 'new' },
  }));
  const old = {
    id: 'old',
    revoked: true,
    temporaryInstancesOnly: true,
    expiresAt: UNTIL,
  };
  const workspace = { id: 'w1', name: 'desk', keyId: 'old' };
  const service = new WorkspaceKeyService(
    { findBy: async () => [{ projectId: 'p1' }] } as never,
    { update: jest.fn() } as never,
    {
      update: async () => ({ affected: 0 }),
      findOneBy: async () => old,
    } as never,
    { generateApiKey, disarm: jest.fn() } as never,
    { canInWholeProject: async () => true } as never,
    {} as never,
    {} as never,
  );
  await service.narrow(workspace as never, { userId: 'ada' } as never);
  expect(generateApiKey).toHaveBeenCalledWith(
    'Workspace desk',
    'ada',
    UNTIL,
    expect.any(Array),
    [],
    ['p1'],
    true,
  );
  expect(workspace.keyId).toBe('new');
});
