import { ForbiddenException } from '@nestjs/common';
import { PolicyEngineService } from '../../iam/services/policy-engine.service';
import { ApplicationAccessService } from './application-access.service';
import { IdentityRole } from '../../auth/entities/user.entity';
import { IAM_ROLE } from '../../iam/constants/iam-roles';
import { IAM_PERMISSION } from '../../iam/constants/iam-permissions';
import { APPLICATION_CEILING_CODE } from '../../auth/utils/credential-ceiling.util';

const PROJECTS: Record<string, object> = {
  a: { id: 'a', slug: 'shop', ownerUserId: null },
  b: { id: 'b', slug: 'billing', ownerUserId: null },
  mine: { id: 'mine', slug: 'personal-1', ownerUserId: 'u' },
};

function accessWith(...bindings: object[]) {
  const qb: Record<string, unknown> = {};
  qb.where = () => qb;
  qb.orWhere = () => qb;
  qb.getMany = async () => bindings;
  return new ApplicationAccessService(
    new PolicyEngineService(
      { createQueryBuilder: () => qb } as never,
      { find: async () => [] } as never,
    ),
    {
      findOne: async ({ where }: { where: { id: string } }) =>
        PROJECTS[where.id] ?? null,
    } as never,
    { findOne: async () => ({ name: 'prod', provider: 'hetzner' }) } as never,
    {} as never,
  );
}

const grant = (selector: object, role: string = IAM_ROLE.OPERATOR) => ({
  role,
  scopeType: 'selector',
  scopeRef: null,
  selector,
});
const PERSON = {
  userId: 'u',
  email: 'bob@acme.com',
  role: IdentityRole.USER,
  isAdmin: false,
};
const ADMIN = { ...PERSON, isAdmin: true };
const WRITE = IAM_PERMISSION.APP_WRITE;
const READ = IAM_PERMISSION.APP_READ;

describe('a permission asked of one project', () => {
  it('refuses on project B a person who holds it on project A', async () => {
    const access = accessWith(grant({ project: 'shop' }));
    const can = (projectId: string) =>
      access.canInProject(PERSON as never, WRITE, { projectId });
    expect([await can('a'), await can('b')]).toEqual([true, false]);
    await expect(
      access.assertCanInProject(PERSON as never, WRITE, { projectId: 'b' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('refuses on project B a key limited to project A, even an administrator’s', async () => {
    const key = { ...ADMIN, projectIds: ['a'] } as never;
    const access = accessWith();
    expect(await access.canInProject(key, WRITE, { projectId: 'a' })).toBe(
      true,
    );
    await expect(
      access.assertCanInProject(key, READ, { projectId: 'b' }),
    ).rejects.toMatchObject({ response: { code: APPLICATION_CEILING_CODE } });
  });

  it('does not give a whole project to a key limited to applications', async () => {
    const key = { ...ADMIN, applicationIds: ['app-1'] } as never;
    expect(await accessWith().canInProject(key, READ, { projectId: 'a' })).toBe(
      false,
    );
  });

  it('refuses an administrator’s key whose scopes only read', async () => {
    const key = { ...ADMIN, scopes: ['mcp:app:read'] } as never;
    const access = accessWith();
    expect(await access.canInProject(key, READ, { projectId: 'a' })).toBe(true);
    expect(await access.canInProject(key, WRITE, { projectId: 'a' })).toBe(
      false,
    );
  });

  it('refuses a grant that names single applications', async () => {
    const access = accessWith(grant({ slugs: ['api'], project: 'shop' }));
    expect(
      await access.canInProject(PERSON as never, READ, { projectId: 'a' }),
    ).toBe(false);
  });

  it('counts a grant on a cluster only when the cluster is named', async () => {
    const access = accessWith({
      role: IAM_ROLE.OPERATOR,
      scopeType: 'cluster',
      scopeRef: 'c1',
      selector: null,
    });
    const can = (clusterId?: string) =>
      access.canInProject(PERSON as never, WRITE, {
        projectId: 'a',
        clusterId,
      });
    expect([await can('c1'), await can('c2'), await can()]).toEqual([
      true,
      false,
      false,
    ]);
  });

  it('gives a person their own project, and nobody a project that is not there', async () => {
    const access = accessWith(grant({ owner: 'u' }));
    const can = (projectId: string) =>
      access.canInProject(PERSON as never, WRITE, { projectId });
    expect([await can('mine'), await can('a'), await can('gone')]).toEqual([
      true,
      false,
      false,
    ]);
  });

  it('does not take a permission on one’s own things for all that others put in the project', async () => {
    const own = accessWith(grant({ owner: 'u' }));
    expect(await own.canInWholeProject(PERSON as never, READ, 'mine')).toBe(
      false,
    );
    const whole = accessWith(grant({ project: 'shop' }));
    expect(await whole.canInWholeProject(PERSON as never, READ, 'a')).toBe(
      true,
    );
    expect(await whole.canInWholeProject(PERSON as never, READ, 'b')).toBe(
      false,
    );
  });

  it.each([
    ['another project', { projectIds: ['b'] }],
    ['applications', { applicationIds: ['app-1'] }],
    ['reading', { scopes: ['mcp:app:read'] }],
    ['temporary instances', { temporaryInstancesOnly: true }],
  ])(
    'does not give all of a project to a key limited to %s, an administrator’s too',
    async (_, limits) => {
      const key = { ...ADMIN, ...limits } as never;
      expect(await accessWith().canInWholeProject(key, WRITE, 'a')).toBe(false);
    },
  );

  it('refuses a caller nobody authenticated', async () => {
    await expect(
      accessWith().assertCanInProject(undefined, READ, { projectId: 'a' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});
