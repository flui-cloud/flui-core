jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));

import { ApplicationServiceEntity } from '../../attached-services/entities/application-service.entity';
import { MemoryRepository } from '../../sandbox/testing/memory-repository';
import { StackInstanceEntity } from '../../stacks/entities/stack-instance.entity';
import { StackEntity } from '../../stacks/entities/stack.entity';
import { InstanceReferencesService } from '../../stacks/services/instance-references.service';
import { DeployFromYamlDto } from '../dto/deploy-from-yaml.dto';
import { ApplicationEntity } from '../entities/application.entity';
import { ApplicationEnvVar } from '../interfaces/source-config.interface';
import { parseApplicationManifest } from '../utils/application-manifest.util';
import { ApplicationSourceDeployService } from './application-source-deploy.service';

const yaml = (service = 'backend-bbb222') => `
apiVersion: flui.cloud/v1beta1
kind: Application
metadata:
  name: web
build:
  strategy: dockerfile
deploy:
  port: 8080
  env:
    - name: API_URL
      valueFrom: { service: ${service} }
    - name: API_TOKEN
      valueFrom: { secretRef: backend-bbb222-secret/TOKEN }
`;

const app = (id: string, more: object) =>
  ({
    id,
    slug: id,
    name: id,
    clusterId: 'c1',
    userId: 'u1',
    projectId: 'p1',
    k8sNamespace: 'p-shop',
    metadata: {},
    env: [],
    deletedAt: null,
    stackId: null,
    stackInstanceId: null,
    componentName: null,
    ...more,
  }) as unknown as ApplicationEntity;

const instance = (id: string, code: string) =>
  ({
    id,
    code,
    stackId: 's1',
    clusterId: 'c1',
    namespace: `i-shop-${code}`,
    dependencyChoices: [],
  }) as StackInstanceEntity;

const place = { stackInstanceId: 'i1', componentName: 'web' };

function build() {
  const apps = new MemoryRepository<ApplicationEntity>([
    app('backend-bbb222', { stackId: 's1', componentName: 'api', port: 3000 }),
  ]);
  const tables = new Map<unknown, MemoryRepository<object>>([
    [ApplicationEntity, apps],
    [ApplicationServiceEntity, new MemoryRepository()],
    [
      StackInstanceEntity,
      new MemoryRepository([
        instance('i1', 'one111'),
        instance('i2', 'two222'),
      ]),
    ],
    [StackEntity, new MemoryRepository([{ id: 's1', sharedDependencies: [] }])],
  ]);
  const manager = {
    find: (entity: unknown, query: never) => tables.get(entity)!.find(query),
    findOne: (entity: unknown, query: never) =>
      tables.get(entity)!.findOne(query),
  };
  const references = new InstanceReferencesService({ manager } as never);
  const repository = {
    findByClusterId: async () => apps.rows,
    findById: (id: string) => apps.findOne({ where: { id } }),
    findBySlug: (slug: string) => apps.findOne({ where: { slug } }),
    findWithProject: async () => [],
    update: (id: string, set: object) => apps.update(id, set),
  };
  const service = new (ApplicationSourceDeployService as unknown as new (
    ...args: unknown[]
  ) => ApplicationSourceDeployService)(
    repository,
    {
      findByUserIdAndFullName: async () => ({ id: 'r1', cloneUrl: 'x' }),
      findById: async () => ({ id: 'r1' }),
    },
    { getStatus: async () => ({ connected: true }) },
    { isEnabled: async () => false },
    { getGhcrPatStatus: async () => ({ configured: true, status: 'VALID' }) },
    undefined,
    undefined,
    {
      create: async (
        _cluster: string,
        dto: object,
        _user: string,
        at?: object,
      ) => {
        const made = app(`web-${apps.rows.length}`, { ...dto, ...at });
        apps.rows.push(made);
        return made;
      },
    },
    undefined,
    undefined,
    undefined,
    undefined,
    { getZoneAssignment: async () => null },
    { getClusterEntity: async () => ({ name: 'c', status: 'ready' }) },
    { factsFor: async () => ({ read: false, reason: 'not-found' }) },
    undefined,
    undefined,
    undefined,
    undefined,
    references,
  );
  const deploy = async (at?: typeof place, text = yaml()) =>
    (
      await service.prepareApplicationFromYaml(
        'u1',
        {
          clusterId: 'c1',
          repoFullName: 'acme/web',
          branch: 'main',
          projectId: 'p1',
          yaml: text,
        } as DeployFromYamlDto,
        'u1@example.com',
        at && { place: at },
      )
    ).app;
  const check = (text: string) =>
    service.deployFromYaml(
      'u1',
      {
        clusterId: 'c1',
        repoFullName: 'acme/web',
        yaml: text,
        validateOnly: true,
      } as DeployFromYamlDto,
      'u1@example.com',
      { place },
    );
  return { apps, service, references, deploy, check };
}

const of = (made: ApplicationEntity, name: string) =>
  (made.env as ApplicationEnvVar[]).find((e) => e.name === name);

const PERMANENT = 'http://backend-bbb222-svc.p-shop.svc.cluster.local:3000';
const IN_ONE = 'http://api-one111-svc.i-shop-one111.svc.cluster.local:3000';

describe('one flui.yaml in the permanent space and in a temporary instance', () => {
  it('reaches a different application in each', async () => {
    const { deploy } = build();
    const permanent = await deploy();
    const first = await deploy(place);
    const second = await deploy({ ...place, stackInstanceId: 'i2' });

    expect(of(permanent, 'API_URL')).toEqual({
      name: 'API_URL',
      value: PERMANENT,
      source: 'manifest',
    });
    expect(of(first, 'API_URL')?.value).toBe(IN_ONE);
    expect(of(second, 'API_URL')?.value).toContain('i-shop-two222');
    expect(
      [permanent, first, second].map(
        (a) => of(a, 'API_TOKEN')?.externalSecretRef?.secretName,
      ),
    ).toEqual([
      'backend-bbb222-secret',
      'api-one111-secret',
      'api-two222-secret',
    ]);
  });

  it('refuses a component it lacks, and makes nothing', async () => {
    const { apps, deploy } = build();
    apps.rows.push(app('billing-1', { port: 1 }));
    apps.rows.push(
      app('billing-two222', {
        stackInstanceId: 'i2',
        componentName: 'billing',
      }),
    );
    for (const name of ['billing', 'billing-1', 'billing-two222']) {
      await expect(deploy(place, yaml(name))).rejects.toThrow(
        `"web" needs "${name}"`,
      );
    }
    expect(apps.rows).toHaveLength(3);
  });

  it('says so already when the manifest is only being checked', async () => {
    const { check } = build();
    await expect(check(yaml('billing'))).rejects.toThrow('needs "billing"');
    await expect(check(yaml())).resolves.toMatchObject({ status: 'valid' });
  });

  it('never takes a permanent application into an instance', async () => {
    const { apps, deploy } = build();
    apps.rows.push(
      app('api-one111', {
        stackInstanceId: 'i1',
        componentName: 'api',
        port: 3000,
      }),
    );
    const made = await deploy(undefined, yaml('api-one111'));
    expect(of(made, 'API_URL')).toBeUndefined();
  });

  it('follows the port the component turned out to have', async () => {
    const { apps, deploy, references, service } = build();
    const made = await deploy(place);
    expect((await references.settle(made)).changed).toBe(false);

    const api = app('api-one111', {
      stackInstanceId: 'i1',
      componentName: 'api',
      port: 4000,
    });
    apps.rows.push(api);
    const { env, changed } = await references.settle(made);
    expect(changed).toBe(true);
    expect(env.find((e) => e.name === 'API_URL')?.value).toBe(
      IN_ONE.replace('3000', '4000'),
    );

    await service.applyManifest(
      made.id,
      'abc1234',
      parseApplicationManifest(yaml()),
    );
    expect(of(made, 'API_URL')?.value).toBe(IN_ONE.replace('3000', '4000'));
  });

  it('leaves alone what a person wrote over it', async () => {
    const { deploy, references } = build();
    const made = await deploy(place);
    made.env = [{ name: 'API_URL', value: 'http://mine', source: 'user' }];
    expect(await references.settle(made)).toEqual({
      env: made.env,
      changed: false,
    });
  });
});
