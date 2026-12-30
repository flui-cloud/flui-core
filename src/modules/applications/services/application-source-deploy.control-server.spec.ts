jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));

import { parseApplicationManifest } from '../utils/application-manifest.util';
import { ApplicationSourceDeployService } from './application-source-deploy.service';

const YAML = `
apiVersion: flui.cloud/v1beta1
kind: Application
metadata:
  name: probe
build:
  strategy: dockerfile
deploy:
  port: 3000
  services:
    - name: db
      block: postgresql
      env:
        - name: DB_HOST
          fromService: host
`;

function world(existing?: Record<string, unknown>) {
  const rows: Record<string, unknown>[] = existing ? [existing] : [];
  const patches: Record<string, unknown>[] = [];
  const create = jest.fn(async (_cluster: string, dto: object) => {
    const app = { id: 'app-1', slug: 'probe-1', metadata: {}, ...dto };
    rows.push(app);
    return app;
  });
  const reconcile = jest.fn(async () => ({
    env: [],
    attachments: [],
    ownedNames: [],
  }));
  const service = new (ApplicationSourceDeployService as unknown as new (
    ...args: unknown[]
  ) => ApplicationSourceDeployService)(
    {
      findByClusterId: async () => rows,
      findById: async (id: string) => rows.find((r) => r.id === id) ?? null,
      update: async (id: string, patch: Record<string, unknown>) => {
        patches.push(patch);
        Object.assign(rows.find((r) => r.id === id)!, patch);
      },
    },
    {
      findByUserIdAndFullName: async () => ({
        id: 'repo-1',
        cloneUrl: 'https://github.com/acme/probe.git',
      }),
    },
    { getStatus: async () => ({ connected: true }) },
    { isEnabled: async () => false },
    { getGhcrPatStatus: async () => ({ configured: true, status: 'VALID' }) },
    undefined,
    undefined,
    { create },
    ...new Array(8).fill(undefined),
    { validate: async () => undefined, reconcile },
  );
  const deploy = (dto: object = {}) =>
    service.prepareApplicationFromYaml(
      'u1',
      {
        clusterId: 'c1',
        repoFullName: 'acme/probe',
        branch: 'main',
        yaml: YAML,
        ...dto,
      } as never,
      'u1@x.test',
    );
  return { service, rows, patches, create, reconcile, deploy };
}

const deployed = (more: object = {}) => ({
  id: 'app-1',
  slug: 'probe-1',
  name: 'probe',
  clusterId: 'c1',
  userId: 'u1',
  metadata: {},
  env: [],
  sourceConfig: { type: 'git_build', repositoryId: 'repo-1', branch: 'main' },
  ...more,
});

describe('letting the services of an application run on the server of Flui', () => {
  it('is written on a new application before its services are set up', async () => {
    const { create, reconcile, rows, deploy } = world();
    reconcile.mockImplementation(async () => {
      expect(rows[0].allowMasterPlacement).toBe(true);
      return { env: [], attachments: [], ownedNames: [] };
    });
    await deploy({ allowMasterPlacement: true });
    expect(create).toHaveBeenCalledTimes(1);
    expect(reconcile).toHaveBeenCalledTimes(1);
  });

  it.each([[{}], [{ allowMasterPlacement: false }]])(
    'is left out of a new application when the request is %j',
    async (dto) => {
      const { create, deploy } = world();
      await deploy(dto);
      expect(create.mock.calls[0][1]).not.toHaveProperty(
        'allowMasterPlacement',
      );
    },
  );

  it('given on a second try, is written on the application the first one left', async () => {
    const { rows, create, reconcile, deploy } = world();
    reconcile.mockRejectedValueOnce(new Error('no server for db'));
    await expect(deploy()).rejects.toThrow('no server for db');
    rows[0].clusterId = 'c1';
    await deploy({ allowMasterPlacement: true });
    expect(create).toHaveBeenCalledTimes(1);
    expect(rows).toHaveLength(1);
    expect(rows[0].allowMasterPlacement).toBe(true);
  });

  it('is kept by a later deploy that does not say it', async () => {
    const { rows, patches, deploy } = world(
      deployed({ allowMasterPlacement: true }),
    );
    await deploy();
    await deploy({ allowMasterPlacement: false });
    expect(rows[0].allowMasterPlacement).toBe(true);
    expect(patches.some((p) => 'allowMasterPlacement' in p)).toBe(false);
  });

  it('is kept by a push, which sets up the services of the application as it is', async () => {
    const { service, rows, patches, reconcile } = world(
      deployed({ allowMasterPlacement: true }),
    );
    await service.applyManifest(
      'app-1',
      'abc1234',
      parseApplicationManifest(YAML),
    );
    expect(reconcile).toHaveBeenCalledWith(
      expect.objectContaining({ applicationId: 'app-1' }),
    );
    expect(rows[0].allowMasterPlacement).toBe(true);
    expect(patches.some((p) => 'allowMasterPlacement' in p)).toBe(false);
  });
});
