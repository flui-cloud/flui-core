jest.mock('@kubernetes/client-node', () => ({}));

import { envHashOf } from '../utils/env-hash.util';
import { AppConfigService } from './app-config.service';

describe('saving a secret variable', () => {
  let sealed = 0;
  const encryption = {
    encrypt: (value: string) => `${++sealed}:${value}`,
    decrypt: (value: string) => {
      if (!value.includes(':')) throw new Error('cannot be read');
      return value.slice(value.indexOf(':') + 1);
    },
  };

  const saving = async (stored: string, value: string) => {
    const app = {
      id: 'app-1',
      slug: 'shop',
      k8sNamespace: 'p-shop',
      env: [{ name: 'TOKEN', value: stored, secret: true, source: 'user' }],
    };
    const before = envHashOf(app.env as never);
    const update = jest.fn(async (_: string, change: { env: never }) => {
      app.env = change.env;
    });
    const service = Object.create(AppConfigService.prototype);
    Object.assign(service, {
      logger: { log: () => undefined, warn: () => undefined },
      encryptionService: encryption,
      applicationsRepository: { update },
      kubernetesService: {
        getResource: async () => null,
        replaceManifest: async () => undefined,
      },
      resolveAppAndKubeconfig: async () => ({ app, kubeconfig: 'k' }),
    });
    await service.upsertAppSecret('app-1', { TOKEN: value });
    return {
      held: encryption.decrypt(app.env[0].value),
      asksForRestart: envHashOf(app.env as never) !== before,
    };
  };

  it('asks for no restart when the value is the one it had', async () => {
    expect(await saving('0:one', 'one')).toEqual({
      held: 'one',
      asksForRestart: false,
    });
  });

  it('asks for one when the value is another, or the one before cannot be read', async () => {
    expect(await saving('0:one', 'two')).toEqual({
      held: 'two',
      asksForRestart: true,
    });
    expect(await saving('broken', 'two')).toEqual({
      held: 'two',
      asksForRestart: true,
    });
  });
});
