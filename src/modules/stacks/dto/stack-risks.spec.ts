jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import {
  ACTION_CYCLE_KEY,
  ActionCycleDecl,
} from '../../action-cycle/action-cycle.decorator';
import { StackClonesController } from '../controllers/stack-clones.controller';
import { StackForkPreviewsController } from '../controllers/stack-fork-previews.controller';
import { StackInstanceDefaultsController } from '../controllers/stack-instance-defaults.controller';
import { StackInstanceSettingsController } from '../controllers/stack-instance-settings.controller';
import { StackInstanceController } from '../controllers/stack-instance.controller';
import { StackInstancesController } from '../controllers/stack-instances.controller';
import { StackPreviewsController } from '../controllers/stack-previews.controller';
import { StacksController } from '../controllers/stacks.controller';

const decls = [
  StacksController,
  StackInstancesController,
  StackInstanceController,
  StackInstanceDefaultsController,
  StackInstanceSettingsController,
  StackClonesController,
  StackPreviewsController,
  StackForkPreviewsController,
].flatMap(({ prototype }) =>
  Object.getOwnPropertyNames(prototype).flatMap((name) => {
    const decl: ActionCycleDecl | undefined = Reflect.getMetadata(
      ACTION_CYCLE_KEY,
      (prototype as unknown as Record<string, object>)[name],
    );
    return decl && decl.dryRun?.({}) !== true ? [decl] : [];
  }),
);

const STACKS = '/projects/:projectId/stacks';
const STACK = `${STACKS}/:stackId`;
const INSTANCE = '/projects/:projectId/stack-instances/:instanceId';
const DATA = {
  withoutAnonymization: true,
  uncheckedBackups: true,
  stopOriginal: 5,
  dataKeys: [
    { component: 'api', name: 'K', use: 'new' },
    { component: 'api', name: 'L', use: 'original' },
  ],
};
const ALL_OF_DATA = [
  'data_copied_as_it_is',
  'keys_copied',
  'backup_not_checked',
  'original_stops',
];
const FRESH = ['new backup 1'];

type Case = [string, unknown, string[], string[], string[]?];

/** Action, body, its risks, its notes, what else is taken. */
const CASES: Case[] = [
  [`POST ${STACKS}`, {}, [], ['nothing_restarts']],
  [`PATCH ${STACK}`, {}, [], ['only_the_name']],
  [`PUT ${STACK}/components`, {}, [], ['nothing_restarts']],
  [`POST ${STACKS}/import`, {}, [], ['uses_room']],
  [`DELETE ${STACK}`, null, [], ['applications_stay']],
  [
    `DELETE ${STACK}`,
    { removeInstances: ['a'] },
    ['instances_deleted'],
    ['applications_stay'],
  ],
  [`POST ${STACK}/instances`, { signIn: true }, [], ['uses_room']],
  [
    `POST ${STACK}/instances`,
    { signIn: false },
    ['open_to_anybody'],
    ['uses_room'],
  ],
  [`POST ${STACK}/instances/from-production`, {}, ['data_copied'], []],
  [
    `POST ${STACK}/instances/from-production`,
    { ...DATA, signIn: false },
    [...ALL_OF_DATA, 'open_to_anybody'],
    [],
  ],
  [`PATCH ${INSTANCE}`, { expiresAt: '2027-01-01' }, [], ['new_end']],
  [
    `PATCH ${INSTANCE}`,
    { versions: [], dataChecked: true },
    ['data_not_checked', 'data_copied'],
    ['released_again'],
    FRESH,
  ],
  [`POST ${INSTANCE}/retry`, undefined, [], ['starts_again']],
  [
    `POST ${INSTANCE}/retry`,
    { dataChecked: true },
    ['data_not_checked', 'data_copied'],
    [],
    FRESH,
  ],
  [`POST ${INSTANCE}/data/recreate`, {}, ['data_deleted'], []],
  [`POST ${INSTANCE}/data/restore`, {}, ['data_deleted'], []],
  [
    `POST ${INSTANCE}/recreate-from-production`,
    DATA,
    ['data_deleted', ...ALL_OF_DATA],
    [],
  ],
  [`POST ${INSTANCE}/sleep`, {}, [], ['stops']],
  [`POST ${INSTANCE}/wake`, {}, ['may_add_a_server'], []],
  [`DELETE ${INSTANCE}`, { lastBackup: false }, ['data_deleted'], []],
  [
    `DELETE ${INSTANCE}`,
    { lastBackup: true },
    ['data_deleted', 'not_in_the_backup', 'backup_not_kept'],
    [],
  ],
  [`POST ${INSTANCE}/abandon`, {}, ['leftovers_stay'], []],
  ['PUT /stack-instance-settings', {}, [], ['from_now_on']],
  [
    'PUT /stack-instance-settings',
    { openAddresses: true },
    ['may_be_opened_to_anybody'],
    ['from_now_on'],
  ],
  [`PUT ${STACK}/instance-defaults`, {}, [], ['from_now_on']],
  [
    `PUT ${STACK}/instance-defaults`,
    { signIn: false },
    ['open_to_anybody'],
    ['from_now_on'],
  ],
  [`POST ${STACK}/clone`, {}, [], ['uses_room']],
  [
    `POST ${STACK}/clone/from-production`,
    { dataKeys: [{ component: 'api', name: 'K', use: 'reencrypt' }] },
    ['data_copied', 'reaches_other_services'],
    [],
  ],
  [
    `POST ${STACK}/clone/from-production`,
    DATA,
    [...ALL_OF_DATA, 'reaches_other_services'],
    [],
  ],
  [`POST ${STACK}/cloning/retry`, {}, [], ['starts_again']],
  [
    `POST ${STACK}/cloning/retry`,
    { dataChecked: true },
    ['data_not_checked', 'reaches_other_services'],
    ['starts_again'],
    ['real data'],
  ],
  [
    `POST ${STACK}/cloning/retry-from-production`,
    {},
    ['data_deleted', 'data_copied', 'reaches_other_services'],
    [],
  ],
  [`DELETE ${STACK}/cloning`, {}, ['data_deleted'], []],
  [`PUT ${STACK}/previews`, { create: false }, [], ['turned_off']],
  [
    `PUT ${STACK}/previews`,
    { setUp: ['api'] },
    [],
    ['repositories_change', 'turned_off'],
  ],
  [`PUT ${STACK}/previews`, { comment: true }, [], ['in_your_name']],
  [
    `PUT ${STACK}/previews`,
    { create: true, remove: true, onForcePush: 'recreate' },
    ['instances_deleted', 'data_deleted', 'open_to_anybody', 'uses_room'],
    ['in_your_name'],
    ['open previews that share nothing'],
  ],
  [`POST ${STACK}/previews/pull-requests`, {}, [], ['uses_room']],
  [
    `POST ${STACK}/previews/pull-requests`,
    {},
    ['data_copied'],
    ['uses_room'],
    FRESH,
  ],
  [
    `PUT ${STACK}/previews/forks`,
    {},
    ['code_of_anybody', 'reaches_the_cluster'],
    [],
  ],
  [`DELETE ${STACK}/previews/forks`, {}, [], ['from_now_on']],
];

const saidOf = (action: string, body: unknown, taken: readonly string[] = []) =>
  decls.find((d) => d.action === action).risks(body, taken);

describe('the risks an action of a stack declares', () => {
  it('are looked at here for every one of them', () => {
    expect([...new Set(CASES.map(([action]) => action))].sort()).toEqual(
      decls.map((d) => d.action).sort(),
    );
  });

  // Jest takes a fifth argument a row does not have for its callback.
  it.each(
    CASES.map(([a, b, r, n, taken = []]) => [a, b, r, n, taken] as const),
  )('%s with %j', (action, body, risks, notes, taken) => {
    const said = saidOf(action, body, taken);
    const codes = (level: string) =>
      said.filter((r) => r.level === level).map((r) => r.code);
    expect(codes('risk')).toEqual(risks);
    expect(codes('note')).toEqual(notes);
    for (const { message } of said) {
      expect(message).toMatch(/^[A-Z].*\.$/);
      expect(message.length).toBeLessThan(170);
    }
  });

  it.each(CASES)('%s, whatever is below what the route reads', (action) => {
    const deeper = {
      signIn: false,
      withoutAnonymization: true,
      openAddresses: true,
      dataChecked: true,
      lastBackup: true,
      remove: true,
      expiresAt: '2027-01-01',
      removeInstances: ['a'],
    };
    expect(saidOf(action, { x: deeper, 'x.signIn': false })).toEqual(
      saidOf(action, {}),
    );
  });

  it('do not say that what a last backup keeps is lost', () => {
    const remove = (lastBackup: boolean) =>
      saidOf(`PUT ${STACK}/previews`, { remove: true, lastBackup })[0].message;
    expect(remove(false)).toBe(
      'Instances of closed pull requests go with their data, some of them at once.',
    );
    expect(remove(true)).toBe(
      'Instances of closed pull requests go once their PostgreSQL and MariaDB databases are backed up; the rest of their data goes with them.',
    );
    expect(
      saidOf(`DELETE ${INSTANCE}`, { lastBackup: true }).at(-1).message,
    ).toBe(
      'The backup is deleted after 30 days. Restore it only if you trust what ran in the instance.',
    );
  });

  it('say of the limits what they change for the instances there are', () => {
    const calm =
      'For the instances asked for from now on, in every project. The hours before one falls asleep count for those there are too.';
    for (const openAddresses of [true, false]) {
      expect(
        saidOf('PUT /stack-instance-settings', { openAddresses }).at(-1),
      ).toMatchObject({ message: calm, level: 'note' });
    }
  });
});
