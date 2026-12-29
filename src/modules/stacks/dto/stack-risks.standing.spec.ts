jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { ForbiddenException } from '@nestjs/common';
import { buildCycle } from '../../action-cycle/testing/cycle.harness-spec';
import { StackInstanceDefaultsController } from '../controllers/stack-instance-defaults.controller';
import { StackInstanceController } from '../controllers/stack-instance.controller';
import { StackPreviewsController } from '../controllers/stack-previews.controller';
import { PREVIEWS_OFF } from '../previews/stack-previews.core';
import { declsOf, requestStateWorld } from '../testing/request-state-world';

const decls = declsOf(
  StackInstanceController,
  StackInstanceDefaultsController,
  StackPreviewsController,
).map(({ decl }) => decl);
const STACK = '/projects/:projectId/stacks/:stackId';
const ASKS = `POST ${STACK}/previews/pull-requests`;
const SETS = `PUT ${STACK}/previews`;
const DEFAULTS = `PUT ${STACK}/instance-defaults`;
const PATCHES = 'PATCH /projects/:projectId/stack-instances/:instanceId';

type World = ReturnType<typeof requestStateWorld>;

/** Whether somebody who said "always" to this is asked again. */
async function isAsked(
  world: World,
  action: string,
  body: object,
  more: { operationKey?: string; meanwhile?: () => void } = {},
): Promise<boolean> {
  const decl = decls.find((d) => d.action === action);
  const { binding } = world;
  const cycle = buildCycle({
    decls: [decl],
    subjectNames: world.names,
    targets: {
      describe: async () => {
        more.meanwhile?.();
        return null;
      },
    },
  });
  const [method, path] = action.split(' ');
  cycle.concessions.rows.push({
    id: 'c1',
    ownerUserId: 'u1',
    keyId: 'k1',
    action,
    binding: {},
    revokedAt: null,
    // One that names what it is about is compared with it first.
    target: more.meanwhile ? null : undefined,
  });
  const asked = await cycle.service
    .authorize({
      decl,
      ownerUserId: 'u1',
      keyId: 'k1',
      method,
      path: path.replace(/:(\w+)/g, (_, name) => binding[name as 'stackId']),
      params: binding,
      body,
      operationKey: more.operationKey,
    })
    .then(
      () => false,
      (error) => {
        if (error instanceof ForbiddenException) return true;
        throw error;
      },
    );
  expect(cycle.proposals.rows.filter((p) => p.offersAlways)).toEqual([]);
  return asked;
}

const past = () => ({ expiresAt: new Date(Date.now() - 60_000) });
const having = (stack: object, preview?: object) => {
  const world = requestStateWorld(stack);
  if (preview) world.preview(preview);
  return world;
};
const RECREATE = { previews: { ...PREVIEWS_OFF, onForcePush: 'recreate' } };
const BACKED_UP = { previews: { ...PREVIEWS_OFF, lastBackup: true } };
const FORKS = { forkPreviews: { clusterId: 'c2', by: 'u1', at: '2026-01-01' } };

describe('a standing permission', () => {
  const ASKED: Array<[string, World, string, object]> = [
    [
      'data in one that is there goes',
      having(RECREATE, {}),
      ASKS,
      { number: 7 },
    ],
    ['code of anybody may run', having(FORKS), ASKS, { number: 7 }],
    ['one goes sooner', having({}, {}), PATCHES, { expiresAt: '2027-01-09' }],
    ['no end can be read in it', having({}, {}), PATCHES, { expiresAt: 'x' }],
    ['one kept for its last backup goes', having(BACKED_UP, past()), SETS, {}],
  ];
  it.each(ASKED)(
    'is not enough where %s',
    async (_why, world, action, body) => {
      expect(await isAsked(world, action, body)).toBe(true);
    },
  );

  const COVERED: Array<[string, World, string, object]> = [
    ['nothing of it is there', having(RECREATE), ASKS, { number: 7 }],
    [
      'the data stays',
      having({ previews: PREVIEWS_OFF }, {}),
      ASKS,
      { number: 7 },
    ],
    ['one stays longer', having({}, {}), PATCHES, { expiresAt: '2027-01-12' }],
    ['it moves no end', having({}, {}), PATCHES, { versions: [] }],
    [
      'all of it is turned off',
      having({ ...FORKS, ...BACKED_UP }, {}),
      SETS,
      {},
    ],
    ['none is past its end', having(BACKED_UP), SETS, { create: false }],
    ['only the next ones change', having({}), DEFAULTS, {}],
  ];
  it.each(COVERED)('is enough where %s', async (_why, world, action, body) => {
    expect(await isAsked(world, action, body)).toBe(false);
  });

  it('is not enough where nobody can tell', async () => {
    const world = having({ previews: PREVIEWS_OFF });
    world.down.now = true;
    expect(await isAsked(world, SETS, {})).toBe(true);
  });

  it('is looked at again just before a named call goes', async () => {
    const world = having({
      previews: { ...PREVIEWS_OFF, onForcePush: 'recreate' },
    });
    const meanwhile = () => world.preview();
    const body = { number: 7 };
    expect(
      await isAsked(world, ASKS, body, { operationKey: 'one', meanwhile }),
    ).toBe(true);
  });
});
