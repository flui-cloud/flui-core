jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));

import { ApplicationSourceDeployService } from '../../applications/services/application-source-deploy.service';
import { ADMIN, PROJECT_A, PROJECT_B } from '../testing/stack-world';
import { stackImportWorld } from '../testing/stack-import-world';

const yaml = `kind: Application
apiVersion: flui.cloud/v1beta1
metadata:
  name: api
build:
  strategy: dockerfile
deploy:
  port: 3000
`;
const file = `kind: Stack
apiVersion: flui.cloud/v1beta1
metadata:
  name: Shop
components:
  - name: api
    repository:
      url: https://github.com/acme/shop
      branch: main
`;

it('imports the repository of an application into another project beside it, not over it', async () => {
  const w = stackImportWorld();
  w.repository('acme/shop', 'main', { 'flui.yaml': yaml });
  const original = await w.fromRepository('acme/shop', 'flui.yaml');
  const row = () => w.apps.rows.find((a) => a.id === original.id);
  const before = JSON.stringify(row());
  const built: string[] = [];
  const updated: string[] = [];
  const Real = ApplicationSourceDeployService as unknown as new (
    ...args: unknown[]
  ) => ApplicationSourceDeployService;
  const real = new Real(
    {
      findByClusterId: async (id: string) =>
        w.apps.rows.filter((a) => a.clusterId === id && !a.deletedAt),
      findById: async (id: string) => w.apps.rows.find((a) => a.id === id),
      findWithProject: async (ids: string[]) =>
        w.apps.rows.filter((a) => ids.includes(a.id)),
      update: async (id: string, set: object) => {
        updated.push(id);
        Object.assign(w.apps.rows.find((a) => a.id === id)!, set);
      },
    },
    {
      findByUserIdAndFullName: async () => ({
        id: 'repo-1',
        cloneUrl: 'https://github.com/acme/shop.git',
      }),
    },
    { getStatus: async () => ({ connected: true }) },
    { isEnabled: async () => false },
    { getGhcrPatStatus: async () => ({ configured: true, status: 'VALID' }) },
    undefined,
    {
      generateAndCommitWorkflowV3: async (id: string) => {
        built.push(id);
        w.apps.rows.find((a) => a.id === id)!.status =
          'awaiting_build' as never;
        return { workflowUrl: 'https://github.com/acme/shop' };
      },
    },
    {
      create: async (clusterId: string, dto: Record<string, never>) =>
        w.app('api-second', {
          ...dto,
          clusterId,
          status: 'pending' as never,
        }),
    },
    undefined,
    undefined,
    undefined,
    undefined,
    { getZoneAssignment: async () => null },
    {
      getClusterEntity: async () => ({ name: 'c', status: 'ready' }),
      liveNodeFacts: async () => new Map(),
      listClusters: async () => [],
    },
    { factsFor: async () => ({ read: false, reason: 'not-found' }) },
  );
  (w.files as any).planner.repositories.deploys = real;

  const input = { manifest: file, clusterId: 'c1' };
  const plan = await w.files.import(ADMIN, PROJECT_B, {
    ...input,
    planOnly: true,
  });
  expect(plan.components).toMatchObject([{ action: 'create' }]);
  const done = await w.files.import(ADMIN, PROJECT_B, input);
  expect(done.components).toMatchObject([{ action: 'created' }]);

  expect(updated).not.toContain(original.id);
  expect(built).not.toContain(original.id);
  expect(JSON.stringify(row())).toBe(before);
  const second = w.apps.rows.find(
    (a) => a.id === done.components[0].applicationId,
  )!;
  expect([
    second.id,
    second.projectId,
    second.stackId,
    second.componentName,
  ]).toEqual(['api-second', PROJECT_B, done.stackId, 'api']);
  expect(original.projectId).toBe(PROJECT_A);

  const again = await w.files.import(ADMIN, PROJECT_B, input);
  expect(again.components).toMatchObject([
    { action: 'exists', applicationId: 'api-second' },
  ]);
  expect(built).toEqual(['api-second']);
});
