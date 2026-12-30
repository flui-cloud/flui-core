jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));

import { ExecutionContext } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { routeOf } from '../../iam/constants/instance-key-routes';
import { ApiKeysController } from '../controllers/api-keys.controller';
import { CURRENT_API_KEY_ID } from '../strategies/api-key.strategy';
import { JwtAuthGuard } from './jwt-auth.guard';
import { LentKeyGuard } from './lent-key.guard';

const guard = new LentKeyGuard({
  isLent: async (id: string) => id === 'workspace-key',
} as never);
const call = (keyId: string | undefined, id?: string) =>
  guard.canActivate({
    switchToHttp: () => ({
      getRequest: () => ({
        [CURRENT_API_KEY_ID]: keyId,
        params: id ? { id } : {},
      }),
    }),
  } as unknown as ExecutionContext);

describe('the key of a Workspace or of an Operator', () => {
  it('makes no key, and touches none but itself', async () => {
    for (const id of [undefined, 'another-key']) {
      await expect(call('workspace-key', id)).rejects.toMatchObject({
        status: 403,
        response: { code: 'KEY_ENDS_WITH_WHAT_IT_IS_FOR' },
      });
    }
    await expect(call('workspace-key', 'workspace-key')).resolves.toBe(true);
  });

  it('is the only one held back: any other key, and a person, go on', async () => {
    for (const keyId of ['agent-key', undefined]) {
      await expect(call(keyId)).resolves.toBe(true);
      await expect(call(keyId, 'another-key')).resolves.toBe(true);
    }
  });

  it('is asked about on every route that makes or changes a key, once it is known', () => {
    const { prototype } = ApiKeysController;
    const writes = Object.getOwnPropertyNames(prototype)
      .map((name) => prototype[name as keyof ApiKeysController] as object)
      .filter((handler) => {
        const route = routeOf(handler, ApiKeysController);
        return route && !route.startsWith('GET ');
      });
    expect(writes).toHaveLength(6);
    for (const handler of writes) {
      expect(Reflect.getMetadata(GUARDS_METADATA, handler)).toEqual([
        JwtAuthGuard,
        LentKeyGuard,
      ]);
    }
  });
});
