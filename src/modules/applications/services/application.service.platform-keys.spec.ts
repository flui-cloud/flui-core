jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));

import { ApplicationService } from './application.service';
import { ApplicationsController } from '../controllers/applications.controller';

describe('changing an application of a catalog install', () => {
  const stored = {
    id: 'app-1',
    clusterId: 'c1',
    labels: { 'flui.cloud/catalog-install': 'install-1', team: 'shop' },
    metadata: { catalogInstallId: 'install-1', note: 'old' },
  };

  const update = async (dto: Record<string, unknown>) => {
    const written: Record<string, unknown>[] = [];
    const service = Object.create(ApplicationService.prototype);
    service.findById = async () => stored;
    service.applicationsRepository = {
      update: async (_id: string, data: Record<string, unknown>) => {
        written.push(data);
        return { ...stored, ...data };
      },
    };
    await service.update('app-1', dto);
    return written[0];
  };

  it('keeps the link to its install and the labels Flui reads', async () => {
    await expect(
      update({
        labels: { 'flui-app-id': 'other-id', tier: 'front' },
        metadata: { note: 'new', catalogInstallId: 'install-2' },
      }),
    ).resolves.toEqual({
      labels: { 'flui.cloud/catalog-install': 'install-1', tier: 'front' },
      metadata: { catalogInstallId: 'install-1', note: 'new' },
    });
  });
});

describe('creating an application with labels the platform owns', () => {
  it('stores none of them, whoever asks', async () => {
    const create = jest.fn(async (..._args: unknown[]) => ({ id: 'app-1' }));
    const rest: unknown[] = new Array(12).fill(undefined);
    rest[0] = { assertCanCreate: async () => ({ isAdmin: true }) };
    rest[1] = {
      create,
      findById: async () => ({ id: 'app-1' }),
      toResponseDto: () => ({ id: 'app-1' }),
    };
    rest[6] = { createAuditEvent: async () => null };
    const controller = new (ApplicationsController as unknown as new (
      ...args: unknown[]
    ) => ApplicationsController)(...rest);
    await controller.create(
      'c1',
      {
        name: 'api',
        labels: { 'flui-app-id': 'other-id', team: 'shop' },
        metadata: { catalogInstallId: 'install-2' },
      } as never,
      { user: { userId: 'u1' } } as never,
    );
    expect(create.mock.calls[0][1]).toEqual({
      name: 'api',
      labels: { team: 'shop' },
      metadata: {},
    });
  });
});

describe('saving the variables of an application of a temporary instance', () => {
  const serviceRef = { service: 'api', key: 'url' as const };
  const env = [
    { name: 'API_URL', value: 'http://api:1', source: 'manifest', serviceRef },
    { name: 'MODE', value: 'a', source: 'user' },
  ];
  const save = async (sent: object[]) => {
    const service = Object.create(ApplicationService.prototype);
    service.findById = async () => ({ id: 'app-1', env });
    service.applicationsRepository = {
      update: async (_id: string, data: object) => data,
    };
    return (await service.update('app-1', { env: sent })).env;
  };

  it('keeps an address Flui works out for as long as it comes back unchanged', async () => {
    const saved = await save([
      { name: 'API_URL', value: 'http://api:1' },
      { name: 'MODE', value: 'b' },
    ]);
    expect(saved).toEqual([
      env[0],
      { name: 'MODE', value: 'b', source: 'user' },
    ]);
  });

  it('is written by the person from then on when it does not, and never by the client', async () => {
    const saved = await save([
      { name: 'API_URL', value: 'http://mine:1', serviceRef },
      { name: 'MODE', value: 'a', serviceRef },
    ]);
    expect(saved).toEqual([
      { name: 'API_URL', value: 'http://mine:1', source: 'user' },
      { name: 'MODE', value: 'a', source: 'user' },
    ]);
  });
});
