jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { ApplicationDeployProcessor } from './application-deploy.processor';

describe('ApplicationDeployProcessor reading a guest area', () => {
  const app = { id: 'app-1', k8sNamespace: 'p-area-1' };

  function processorWith(listPodsByLabel: jest.Mock) {
    const proc = Object.create(ApplicationDeployProcessor.prototype);
    proc.logger = { warn: jest.fn() };
    proc.kubernetesService = { listPodsByLabel };
    return proc;
  }

  it('counts what every pod of the area holds except the application’s own', async () => {
    const listPodsByLabel = jest.fn(async () => [
      {
        spec: {
          containers: [
            {
              resources: {
                requests: { cpu: '10m', memory: '32Mi' },
                limits: { cpu: '250m', memory: '256Mi' },
              },
            },
          ],
        },
        status: { phase: 'Running' },
      },
    ]);

    await expect(
      processorWith(listPodsByLabel).othersInArea('kc', app),
    ).resolves.toEqual({
      cpuRequest: 10,
      cpuLimit: 250,
      memoryRequest: 32 * 1024 * 1024,
      memoryLimit: 256 * 1024 * 1024,
    });
    expect(listPodsByLabel).toHaveBeenCalledWith(
      'kc',
      'p-area-1',
      'flui-app-id!=app-1,flui.cloud/pooler-of!=app-1',
    );
  });

  it('deploys on the share of the stack alone when the area cannot be read', async () => {
    const proc = processorWith(
      jest.fn(async () => {
        throw new Error('unreachable');
      }),
    );

    await expect(proc.othersInArea('kc', app)).resolves.toBeNull();
    expect(proc.logger.warn).toHaveBeenCalled();
  });
});
