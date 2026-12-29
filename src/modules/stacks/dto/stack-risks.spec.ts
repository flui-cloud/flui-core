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
import {
  type StackState,
  stateToken,
} from '../../action-cycle/stack-state.core';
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
const now = (state: StackState = {}) => [stateToken(state)];
const FRESH = ['new backup 1', ...now()];
const GROWS = 'may_add_a_server';
/** The longest there can be of each. */
const ALL = now({
  shares: ['x', 'y', 'z'].map(
    (c) => `"${c.repeat(255)}" of "${c.repeat(255)}"`,
  ),
  carriesKeys: true,
  reachesOut: true,
  open: true,
  losesRewritten: true,
  losesKept: true,
  stopsLastBackup: true,
  removesClosed: true,
  forks: true,
  lastBackup: true,
  removeAfterHours: 8760,
  endsAt: '2027-01-01T00:00:00.000Z',
});

type Case = [string, unknown, string[], string[], string[]?];

/** Action, body, its risks, its notes, what else is taken. */
const CASES: Case[] = [
  [`POST ${STACKS}`, {}, [], ['nothing_restarts']],
  [`PATCH ${STACK}`, {}, [], ['only_the_name']],
  [`PUT ${STACK}/components`, {}, [], ['nothing_restarts']],
  [`POST ${STACKS}/import`, {}, [], [GROWS, 'uses_room']],
  [`DELETE ${STACK}`, null, [], ['applications_stay']],
  [
    `DELETE ${STACK}`,
    { removeInstances: ['a'] },
    ['instances_deleted'],
    ['applications_stay'],
  ],
  [
    `POST ${STACK}/instances`,
    { signIn: true },
    [],
    [GROWS, 'uses_room'],
    now(),
  ],
  [
    `POST ${STACK}/instances`,
    { signIn: false },
    ['open_to_anybody', 'shares_with_original'],
    ['reaches_the_internet', GROWS, 'uses_room'],
    now({ shares: ['"mail"'], reachesOut: true }),
  ],
  [`POST ${STACK}/instances/from-production`, {}, ['data_copied'], [GROWS]],
  [
    `POST ${STACK}/instances/from-production`,
    { ...DATA, signIn: false },
    [...ALL_OF_DATA, 'open_to_anybody'],
    [GROWS],
  ],
  [
    `PATCH ${INSTANCE}`,
    { expiresAt: '2027-01-01' },
    [],
    ['new_end'],
    now({ endsAt: '2026-12-31T00:00:00.000Z' }),
  ],
  [
    `PATCH ${INSTANCE}`,
    { versions: [], dataChecked: true },
    ['data_not_checked', 'data_copied'],
    [GROWS, 'released_again'],
    FRESH,
  ],
  [`POST ${INSTANCE}/retry`, undefined, [], [GROWS, 'starts_again']],
  [
    `POST ${INSTANCE}/retry`,
    { dataChecked: true },
    ['data_not_checked', 'data_copied'],
    [GROWS],
    FRESH,
  ],
  [`POST ${INSTANCE}/data/recreate`, {}, ['data_deleted'], [GROWS]],
  [`POST ${INSTANCE}/data/restore`, {}, ['data_deleted'], [GROWS]],
  [
    `POST ${INSTANCE}/recreate-from-production`,
    DATA,
    ['data_deleted', ...ALL_OF_DATA],
    [GROWS],
  ],
  [`POST ${INSTANCE}/sleep`, {}, [], ['stops']],
  [`POST ${INSTANCE}/wake`, {}, [], [GROWS]],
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
  [
    `PUT ${STACK}/instance-defaults`,
    {},
    ['reaches_the_internet'],
    ['from_now_on'],
    now({ network: 'closed' }),
  ],
  [
    `PUT ${STACK}/instance-defaults`,
    { signIn: false },
    ['open_to_anybody'],
    ['from_now_on'],
    now({ network: 'open' }),
  ],
  [`POST ${STACK}/clone`, {}, [], [GROWS, 'uses_room'], now()],
  [
    `POST ${STACK}/clone/from-production`,
    { dataKeys: [{ component: 'api', name: 'K', use: 'reencrypt' }] },
    ['data_copied', 'reaches_other_services'],
    [GROWS],
    now(),
  ],
  [
    `POST ${STACK}/clone/from-production`,
    DATA,
    [...ALL_OF_DATA, 'reaches_other_services'],
    [GROWS],
    now(),
  ],
  [`POST ${STACK}/cloning/retry`, {}, [], [GROWS, 'starts_again']],
  [
    `POST ${STACK}/cloning/retry`,
    { dataChecked: true },
    ['data_not_checked', 'reaches_other_services'],
    [GROWS, 'starts_again'],
    ['real data'],
  ],
  [
    `POST ${STACK}/cloning/retry-from-production`,
    {},
    ['data_deleted', 'data_copied', 'reaches_other_services'],
    [GROWS],
  ],
  [`DELETE ${STACK}/cloning`, {}, ['data_deleted'], []],
  [`PUT ${STACK}/previews`, { create: false }, [], ['turned_off'], now()],
  [
    `PUT ${STACK}/previews`,
    {},
    ['instances_deleted'],
    ['turned_off'],
    now({ losesKept: true }),
  ],
  [
    `PUT ${STACK}/previews`,
    { setUp: ['api'] },
    [],
    ['repositories_change', 'turned_off'],
    now(),
  ],
  [
    `PUT ${STACK}/previews`,
    { comment: true },
    [],
    ['addresses_in_comments', 'in_your_name'],
    now(),
  ],
  [
    `PUT ${STACK}/previews`,
    { create: true, remove: true, onForcePush: 'recreate' },
    ['instances_deleted', 'data_deleted', 'open_to_anybody'],
    ['uses_room', GROWS, 'in_your_name'],
    now({ open: true }),
  ],
  [`POST ${STACK}/previews/pull-requests`, {}, [], [GROWS, 'uses_room'], now()],
  [
    `POST ${STACK}/previews/pull-requests`,
    {},
    ['data_copied'],
    [GROWS, 'uses_room'],
    FRESH,
  ],
  [
    `PUT ${STACK}/previews/forks`,
    {},
    ['code_of_anybody', 'reaches_the_cluster'],
    [],
  ],
  [`DELETE ${STACK}/previews/forks`, {}, [], ['from_now_on'], now()],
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
    for (const { message } of [...said, ...saidOf(action, body, ALL)]) {
      expect(message).toMatch(/^[A-Z].*\.$/);
      expect(message.length).toBeLessThan(170);
    }
  });

  it('say what Flui does without asking as a note, not as a danger', () => {
    const levels = new Map(
      CASES.flatMap(([action, body, , , taken]) =>
        saidOf(action, body, taken).map((r) => [r.code, r.level] as const),
      ),
    );
    expect(levels.get(GROWS)).toBe('note');
    expect(levels.get('uses_room')).toBe('note');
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
    expect(saidOf(action, { x: deeper, 'x.signIn': false }, now())).toEqual(
      saidOf(action, {}, now()),
    );
  });

  it('do not say that what a last backup keeps is lost', () => {
    const remove = (lastBackup: boolean) =>
      saidOf(`PUT ${STACK}/previews`, { remove: true }, now({ lastBackup }))[0]
        .message;
    expect(remove(false)).toBe(
      'Instances of closed pull requests go with their data, some of them at once.',
    );
    expect(remove(true)).toBe(
      'Instances of closed pull requests go once PostgreSQL and MariaDB are backed up. The rest of their data goes, and some go without a backup.',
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
