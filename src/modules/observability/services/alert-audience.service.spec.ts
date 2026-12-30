jest.mock('@kubernetes/client-node', () => ({}));
import {
  AlertAudienceService,
  hears,
  permissionsToHear,
} from './alert-audience.service';
import { PolicyEngineService } from '../../iam/services/policy-engine.service';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { IamBinding, IamPrincipal } from '../../iam/interfaces/iam.types';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { IdentityRole } from '../../auth/entities/user.entity';
import {
  NEW_ADDRESS_ALERT,
  WITHOUT_CERTIFICATE_ALERT,
} from '../../security/node-access/node-access.core';

const engine = new PolicyEngineService({} as never, {} as never);
const global = (role: string): IamBinding => ({
  role,
  scopeType: 'global',
  scopeRef: null,
  selector: null,
});
const onOneCluster = (role: string): IamBinding => ({
  role,
  scopeType: 'cluster',
  scopeRef: 'c1',
  selector: null,
});
const access = (bindings: IamBinding[], isAdmin = false) =>
  engine.accessFrom(bindings, isAdmin);

describe('who hears an alert nobody owns', () => {
  it('asks the Access section too for a sign-in to a node', () => {
    expect(permissionsToHear(NEW_ADDRESS_ALERT)).toEqual([
      IAM_PERMISSION.CLUSTER_MANAGE,
      IAM_PERMISSION.IAM_ASSIGN_ROLE,
    ]);
    expect(permissionsToHear('FluiNodeDown')).toEqual([
      IAM_PERMISSION.CLUSTER_MANAGE,
    ]);
  });

  it.each([
    ['an administrator', access([], true), true],
    ['an owner of the installation', access([global('owner')]), true],
    ['a maintainer of the installation', access([global('maintainer')]), true],
    ['a platform operator', access([global('platform_operator')]), true],
    [
      'a maintainer of one cluster',
      access([onOneCluster('maintainer')]),
      false,
    ],
    ['a viewer', access([global('viewer')]), false],
    ['an operator', access([global('operator')]), false],
    ['a guest sharing the cluster', access([global('sandbox')]), false],
    ['a demo visitor', access([global('sandbox_visitor')]), false],
  ])('%s', (_who, a, expected) => {
    expect(hears(a, permissionsToHear(WITHOUT_CERTIFICATE_ALERT))).toBe(
      expected,
    );
  });
});

describe('AlertAudienceService', () => {
  it.each([
    { applicationIds: ['a1'] },
    { projectIds: ['p1'] },
    { temporaryInstancesOnly: true },
  ])(
    'tells nothing of the installation to a key made for a part of it: %j',
    async (part) => {
      const audience = new AlertAudienceService({} as never, {} as never);
      const key = { userId: 'admin-1', isAdmin: true, ...part };
      expect(await audience.mayHear(key as never, 'FluiNodeDown')).toBe(false);
    },
  );

  const grants: Record<string, IamBinding[]> = {
    'maintainer-1': [global('maintainer')],
    'guest-1': [global('sandbox')],
    'cluster-owner-1': [onOneCluster('owner')],
  };
  const policy = {
    resolveAccess: jest.fn(async (p: IamPrincipal) =>
      access(grants[p.userId] ?? [], !!p.isAdmin),
    ),
  };
  const person = (userId: string, extra: Partial<AuthenticatedUser> = {}) =>
    ({
      userId,
      email: `${userId}@example.test`,
      roles: {},
      role: IdentityRole.USER,
      isAdmin: false,
      ...extra,
    }) as AuthenticatedUser;

  it('rings a signed-in maintainer and never a guest or the owner of one cluster', async () => {
    const service = new AlertAudienceService(policy as never, {} as never);
    expect(
      await service.mayHear(person('maintainer-1'), NEW_ADDRESS_ALERT),
    ).toBe(true);
    expect(await service.mayHear(person('guest-1'), NEW_ADDRESS_ALERT)).toBe(
      false,
    );
    expect(
      await service.mayHear(person('cluster-owner-1'), 'FluiNodeDown'),
    ).toBe(false);
    expect(await service.mayHear(undefined, 'FluiNodeDown')).toBe(false);
  });

  it('does not ring an administrator’s agent key whose scopes stop short of the infrastructure', async () => {
    const service = new AlertAudienceService(policy as never, {} as never);
    const key = person('admin-1', { isAdmin: true, scopes: ['mcp:app:read'] });
    expect(await service.mayHear(key, 'FluiNodeDown')).toBe(false);
    expect(
      await service.mayHear(
        person('admin-1', { isAdmin: true }),
        'FluiNodeDown',
      ),
    ).toBe(true);
  });

  it('emails administrators and holders of the area, not guests', async () => {
    const users = {
      find: jest.fn().mockResolvedValue([
        { id: 'admin-1', email: 'admin-1@example.test', isAdmin: true },
        {
          id: 'maintainer-1',
          email: 'maintainer-1@example.test',
          isAdmin: false,
        },
        { id: 'guest-1', email: 'guest-1@example.test', isAdmin: false },
        {
          id: 'cluster-owner-1',
          email: 'cluster-owner-1@example.test',
          isAdmin: false,
        },
        { id: 'nobody', email: null, isAdmin: true },
      ]),
    };
    const service = new AlertAudienceService(policy as never, users as never);

    expect(await service.mailRecipients(NEW_ADDRESS_ALERT)).toEqual([
      { id: 'admin-1', email: 'admin-1@example.test' },
      { id: 'maintainer-1', email: 'maintainer-1@example.test' },
    ]);
    expect(users.find).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ kind: 'person' }),
      }),
    );
  });
});
