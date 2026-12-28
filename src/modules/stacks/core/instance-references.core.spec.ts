import { ServiceRefKey } from '../../applications/utils/manifest-env.util';
import { SharedDependencyOnCopy } from '../entities/stack.entity';
import {
  InstanceSurroundings,
  componentFor,
  secretNameInInstance,
  serviceValueInInstance,
} from './instance-references.core';

const { SHARE, ASK } = SharedDependencyOnCopy;
const by = { stackInstanceId: 'i1', componentName: 'web' };

const world = (
  over: Partial<InstanceSurroundings> = {},
): InstanceSurroundings => ({
  instance: {
    id: 'i1',
    code: 'k3m9x2',
    namespace: 'i-shop-k3m9x2',
    clusterId: 'c1',
    dependencyChoices: [],
  },
  running: [],
  source: [
    { id: 'web', slug: 'web-aaa111', componentName: 'web', port: 8080 },
    { id: 'api', slug: 'backend-bbb222', componentName: 'api', port: 3000 },
    { id: 'db', slug: 'postgres-ccc333', componentName: 'data', port: 5432 },
  ],
  attached: [{ applicationId: 'api', name: 'db', bbApplicationId: 'db' }],
  shared: [],
  sharedApps: [],
  ...over,
});

const value = (
  service: string,
  over: Partial<InstanceSurroundings> = {},
  key: ServiceRefKey = 'url',
) => serviceValueInInstance(world(over), { service, key }, by);

const refusal = (work: () => unknown) => {
  try {
    work();
  } catch (error) {
    return (
      error as { getResponse(): { code: string; message: string } }
    ).getResponse();
  }
  return null;
};

const API = 'http://api-k3m9x2-svc.i-shop-k3m9x2.svc.cluster.local:3000';

describe('names written inside a temporary instance', () => {
  it.each([
    ['its name in the stack', 'api'],
    ['the slug of the permanent one', 'backend-bbb222'],
  ])('finds a component by %s, before it exists', (_how, ref) => {
    expect(value(ref)).toBe(API);
  });

  it('gives the same address once it exists, at the port it has now', () => {
    const running = [
      { id: 'c', slug: 'api-k3m9x2', componentName: 'api', port: 3000 },
    ];
    expect(value('api', { running })).toBe(API);
    running[0].port = 4000;
    expect(value('api', { running }, 'port')).toBe('4000');
  });

  it.each(['data', 'postgres-ccc333', 'api-db'])(
    'finds the database of a component as %s, under the name it has here',
    (ref) => {
      const running = [
        { id: 'd', slug: 'api-db-k3m9x2', componentName: 'api-db', port: 5432 },
      ];
      expect(value(ref, { running }, 'host')).toBe(
        'api-db-k3m9x2-svc.i-shop-k3m9x2.svc.cluster.local',
      );
    },
  );

  it('names the component that is missing', () => {
    expect(refusal(() => value('billing'))).toEqual(
      expect.objectContaining({
        code: 'STACK_INSTANCE_COMPONENT_MISSING',
        message: expect.stringContaining('"web" needs "billing"'),
      }),
    );
  });

  it('lets a component point at itself when the stack is gone', () => {
    expect(value('web', { source: [] }, 'host')).toContain('web-k3m9x2-svc.');
  });

  it('says what a permanent application is called here', () => {
    expect(
      ['api', 'db', 'other'].map((id) => componentFor(world(), id)),
    ).toEqual(['api', 'api-db', null]);
  });

  describe('something the stack shares', () => {
    const mail = {
      id: 'm',
      slug: 'mail-ddd444',
      port: 25,
      k8sNamespace: 'p-shop',
      clusterId: 'c1',
      stackInstanceId: null as string | null,
    };
    const shares = (over: object = {}, app: object = {}) => ({
      shared: [{ name: 'mail', applicationId: 'm', onCopy: SHARE, ...over }],
      sharedApps: [{ ...mail, ...app }],
    });

    it.each(['mail', 'mail-ddd444'])('is the same one, asked as %s', (ref) => {
      expect(value(ref, shares())).toBe(
        'http://mail-ddd444-svc.p-shop.svc.cluster.local:25',
      );
    });

    it.each([
      ['deleted', { shared: shares().shared, sharedApps: [] }],
      ['on another cluster', shares({}, { clusterId: 'c2' })],
      ['in an instance', shares({}, { stackInstanceId: 'i9' })],
      ['asked about and not answered', shares({ onCopy: ASK })],
    ])('is refused when it is %s', (_why, over) => {
      expect(refusal(() => value('mail', over))?.code).toBe(
        'STACK_INSTANCE_DEPENDENCY',
      );
    });

    it('is what the instance answered when the stack asks', () => {
      const { instance } = world();
      const over = {
        ...shares({ onCopy: ASK }),
        instance: {
          ...instance,
          dependencyChoices: [{ name: 'mail', address: 'smtp.test:2525' }],
        },
      };
      expect(value('mail', over, 'host')).toBe('smtp.test');
      expect(value('mail', over, 'port')).toBe('2525');
    });

    it.each([
      ['https://pay.test/v1', 'url', 'https://pay.test/v1'],
      ['https://pay.test/v1', 'port', '443'],
      ['pay.test', 'url', 'http://pay.test'],
    ])('at the address %s gives as %s: %s', (address, key, expected) => {
      const shared = [{ name: 'pay', address, onCopy: SHARE }];
      expect(value('pay', { shared }, key as ServiceRefKey)).toBe(expected);
    });

    it('says so when its address has no port to give', () => {
      const shared = [{ name: 'pay', address: 'pay.test', onCopy: SHARE }];
      expect(
        refusal(() => value('pay', { shared }, 'port'))?.message,
      ).toContain('does not say its port');
    });

    it('never gives its secrets', () => {
      expect(
        refusal(() =>
          secretNameInInstance(world(shares()), 'mail-ddd444-secret', by),
        )?.message,
      ).toContain('never its passwords');
    });
  });

  it('reads the secret of the copy, not of the permanent one', () => {
    const secret = (name: string) => secretNameInInstance(world(), name, by);
    expect(secret('backend-bbb222-secret')).toBe('api-k3m9x2-secret');
    expect(secret('postgres-ccc333-secret')).toBe('api-db-k3m9x2-secret');
    expect(secret('tls-cert')).toBe('tls-cert');
    expect(refusal(() => secret('billing-secret'))?.code).toBe(
      'STACK_INSTANCE_COMPONENT_MISSING',
    );
  });
});
