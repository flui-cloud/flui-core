jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { CatalogInstallProcessor } from './catalog-install.processor';
import { DEFAULT_SANDBOX_QUOTA } from '../../sandbox/constants/sandbox-quota.manifest';
import {
  StackMember,
  areaInUse,
  fitStackToArea,
} from '../../applications/utils/guest-area-fit';

type Component = {
  name: string;
  resources: {
    requests: { cpu: string; memory: string };
    limits: { cpu: string; memory: string };
  };
  scaling: {
    horizontal: { enabled: boolean };
    vertical: { enabled: boolean };
  };
};

const component = (
  name: string,
  requests: { cpu: string; memory: string },
  limits: { cpu: string; memory: string },
): Component => ({
  name,
  resources: { requests, limits },
  scaling: { horizontal: { enabled: false }, vertical: { enabled: false } },
});

const processor = Object.create(
  CatalogInstallProcessor.prototype,
) as unknown as {
  siblingsToCome: (
    order: Component[],
    index: number,
    existing: Map<string, unknown>,
    install: { resourceOverrides?: unknown },
  ) => StackMember[];
};

const umami = [
  component(
    'db',
    { cpu: '100m', memory: '256Mi' },
    { cpu: '1', memory: '1Gi' },
  ),
  component(
    'app',
    { cpu: '100m', memory: '256Mi' },
    { cpu: '1', memory: '1Gi' },
  ),
];

const asMember = (c: Component, id = c.name): StackMember => ({
  id,
  replicas: 1,
  resources: {
    cpu: { request: c.resources.requests.cpu, limit: c.resources.limits.cpu },
    memory: {
      request: c.resources.requests.memory,
      limit: c.resources.limits.memory,
    },
  },
});

const podOf = (app: StackMember) => ({
  spec: {
    containers: [
      {
        resources: {
          requests: {
            cpu: app.resources.cpu?.request ?? '0',
            memory: app.resources.memory?.request ?? '0',
          },
          limits: {
            cpu: app.resources.cpu?.limit ?? '0',
            memory: app.resources.memory?.limit ?? '0',
          },
        },
      },
    ],
  },
  status: { phase: 'Running' },
});

describe('a composed install deployed into a guest area', () => {
  it('counts the components still to come, so the first does not take the whole area', () => {
    const pending = processor.siblingsToCome(umami, 0, new Map(), {});
    expect(pending.map((m) => m.id)).toEqual(['pending:app']);

    const db = fitStackToArea(
      asMember(umami[0]),
      pending,
      DEFAULT_SANDBOX_QUOTA,
      areaInUse([]),
    );
    expect(db.resources.cpu?.request).toBe('50m');
    expect(db.resources.memory?.request).toBe('128Mi');

    const app = fitStackToArea(
      asMember(umami[1]),
      [db],
      DEFAULT_SANDBOX_QUOTA,
      areaInUse([podOf(db)]),
    );
    expect(app.resources.cpu?.request).toBe('50m');
    expect(app.resources.memory?.request).toBe('128Mi');
  });

  it('leaves out a component a resumed install already created', () => {
    const pending = processor.siblingsToCome(
      umami,
      0,
      new Map([['app', {}]]),
      {},
    );
    expect(pending).toEqual([]);
  });

  it('counts the overrides of the install, as the created component will carry them', () => {
    const [app] = processor.siblingsToCome(umami, 0, new Map(), {
      resourceOverrides: { memory: { request: '64Mi' } },
    });
    expect(app.resources.memory?.request).toBe('64Mi');
    expect(app.resources.cpu?.request).toBe('100m');
  });

  it('has nothing left to count for the last component', () => {
    expect(processor.siblingsToCome(umami, 1, new Map(), {})).toEqual([]);
  });
});
