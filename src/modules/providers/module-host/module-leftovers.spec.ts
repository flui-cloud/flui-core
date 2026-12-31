import { Logger } from '@nestjs/common';
import { ModuleCloudProvider } from './module-cloud-provider';
import { ModuleFirewall } from './module-firewall';
import { ModuleLeftovers } from './module-leftovers';
import { OperationFailedError } from './operation-runner';

describe('what a refused creation left behind', () => {
  it('is gone before a second try goes on, and only that try waits', async () => {
    let gone: () => void = () => undefined;
    const module = {
      madeUnder: async () => [],
      run: () => new Promise<void>((resolve) => (gone = resolve)),
      forget: async () => undefined,
    };
    const leftovers = new ModuleLeftovers(
      module as never,
      new Logger('leftovers'),
    );
    const failure = new OperationFailedError('No room.', {
      key: 'shop',
      method: 'servers.create',
      state: 'failed',
      resources: [{ type: 'volume', id: 'v1' }],
    } as never);

    const cleaning = leftovers.cleanUp('shop', 'shop-master', failure);
    const order: string[] = [];
    const second = leftovers.settled('shop').then(() => order.push('second'));
    await leftovers.settled('blog').then(() => order.push('another'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(order).toEqual(['another']);

    gone();
    await Promise.all([cleaning, second]);
    expect(order).toEqual(['another', 'second']);
  });

  it.each([
    [
      'firewalls.create',
      'firewall',
      (module: never) =>
        new ModuleFirewall(module).createFirewall({
          name: 'flui-shop',
          rules: [],
        } as never),
    ],
    [
      'networks.create',
      'network',
      (module: never) =>
        new ModuleCloudProvider(module).createVNet({
          name: 'shop-network',
          ipRange: '10.1.0.0/16',
          networkZone: 'milan',
        } as never),
    ],
  ])('is deleted for %s as well', async (method, type, create) => {
    const made = { type, id: 'half' };
    const asked: unknown[] = [];
    const module = {
      descriptor: { id: 'oracle', name: 'Oracle Cloud', version: '1.0.0' },
      has: () => true,
      madeUnder: async () => [made],
      forget: jest.fn(),
      run: async (what: string, key: string, params: unknown) => {
        if (what === 'resources.delete') return asked.push(params);
        throw new OperationFailedError('Not a rule.', {
          key,
          method: what,
          state: 'failed',
          resources: [made],
        } as never);
      },
    };
    await expect(create(module as never)).rejects.toThrow('Not a rule.');
    expect(asked).toEqual([{ resources: [made] }]);
    expect(module.forget).toHaveBeenCalledWith(expect.any(String), method);
  });
});
