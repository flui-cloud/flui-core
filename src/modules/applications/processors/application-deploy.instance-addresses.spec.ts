jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { ApplicationDeployProcessor } from './application-deploy.processor';

const serviceRef = { service: 'api', key: 'url' };
const before = [{ name: 'API_URL', value: 'http://api:3000', serviceRef }];
const now = [{ name: 'API_URL', value: 'http://api:4000', serviceRef }];
/** What somebody saved while the release was already on its way. */
const meanwhile = [
  before[0],
  { name: 'MODE', value: 'new' },
  { name: 'OTHER_URL', value: 'http://mine' },
];

describe('a release inside a temporary instance', () => {
  const release = async (stackInstanceId: string | null) => {
    const stored = { env: meanwhile as object[] };
    const update = jest.fn();
    const changeEnv = jest.fn(
      async (_id: string, change: (env: object[]) => object[]) => {
        stored.env = change(stored.env);
      },
    );
    const settle = jest.fn(async () => ({ env: now, changed: true }));
    const rendered: unknown[] = [];
    const proc = Object.create(ApplicationDeployProcessor.prototype);
    Object.assign(proc, {
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
      eventsGateway: {
        emitOperationProgress: jest.fn(),
        emitOperationFailed: jest.fn(),
      },
      applicationsRepository: {
        findById: async () => ({
          id: 'a1',
          slug: 'web-1',
          name: 'web',
          clusterId: 'c1',
          k8sNamespace: 'i-shop-1',
          sourceType: 'docker_image',
          env: before,
          stackInstanceId,
        }),
        findNamespaceNeighbours: async () => [],
        updateStatus: jest.fn(),
        update,
        changeEnv,
      },
      clusterRepository: {
        manager: { findOne: async () => null },
        findOne: async () => ({ kubeconfigEncrypted: 'x' }),
      },
      encryptionService: { decrypt: () => 'kc' },
      tenants: { findOne: async () => null },
      workloadNamespace: { ensure: jest.fn() },
      assertAttachedServicesReady: jest.fn(),
      ensureDedicatedPlacement: async (a: unknown) => a,
      updateOperation: jest.fn(),
      instanceReferences: { settle },
      manifestGenerator: {
        generateForDockerImage: (app: { env: unknown }) => {
          rendered.push(app.env);
          throw new Error('far enough');
        },
      },
    });
    await proc
      .handleDeploy({
        data: {
          operationId: 'op1',
          applicationId: 'a1',
          deployType: 'initial',
        },
      })
      .catch(() => undefined);
    return { rendered, update, settle, stored, changeEnv };
  };

  it('reads the addresses of its components again, and keeps them', async () => {
    const { rendered, stored, update } = await release('i1');
    expect(rendered).toEqual([now]);
    expect(stored.env).toEqual([now[0], ...meanwhile.slice(1)]);
    expect(update).not.toHaveBeenCalledWith('a1', expect.anything());
  });

  it('changes nothing for any other application', async () => {
    const { rendered, changeEnv, settle } = await release(null);
    expect(rendered).toEqual([before]);
    expect(settle).not.toHaveBeenCalled();
    expect(changeEnv).not.toHaveBeenCalled();
  });
});
