jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { RouteParamtypes } from '@nestjs/common/enums/route-paramtypes.enum';
import { defaultMetadataStorage } from 'class-transformer/cjs/storage';
import { getMetadataStorage } from 'class-validator';
import { StackClonesController } from '../controllers/stack-clones.controller';
import { StackForkPreviewsController } from '../controllers/stack-fork-previews.controller';
import { StackInstanceDefaultsController } from '../controllers/stack-instance-defaults.controller';
import { StackInstanceSettingsController } from '../controllers/stack-instance-settings.controller';
import { StackInstanceController } from '../controllers/stack-instance.controller';
import { StackInstancesController } from '../controllers/stack-instances.controller';
import { StackPreviewsController } from '../controllers/stack-previews.controller';
import { StacksController } from '../controllers/stacks.controller';
import { SharedDependencyOnCopy } from '../entities/stack.entity';
import { declsOf, requestStateWorld } from '../testing/request-state-world';

type Class = new () => object;

/** Every field a body of this class may hold, those below included. */
function fieldsOf(dto: Class, prefix = ''): string[] {
  const names = new Set(
    getMetadataStorage()
      .getTargetValidationMetadatas(dto, '', true, false)
      .map((m) => m.propertyName),
  );
  return [...names].flatMap((name) => {
    const below = defaultMetadataStorage.findTypeMetadata(dto, name);
    const type = below?.typeFunction?.() as Class | undefined;
    return [
      `${prefix}${name}`,
      ...(type && ![Date, Number].includes(type as never)
        ? fieldsOf(type, `${prefix}${name}.`)
        : []),
    ];
  });
}

/** What the route is sent: its body, or its query where it takes nothing else. */
function takes(prototype: object, handler: string): Class | undefined {
  const args = Reflect.getMetadata(
    ROUTE_ARGS_METADATA,
    prototype.constructor,
    handler,
  ) as Record<string, { index: number }>;
  const types = Reflect.getMetadata(
    'design:paramtypes',
    prototype,
    handler,
  ) as Class[];
  const at = [RouteParamtypes.BODY, RouteParamtypes.QUERY]
    .map((kind) => Object.keys(args).find((k) => k.startsWith(`${kind}:`)))
    .find(Boolean);
  return at && types[args[at].index];
}

/** Why it changes none of the risks, or two bodies that differ only by it and are told apart. */
type Field = string | [object, object];
type Fields = Record<string, Field>;

const world = () => {
  const made = requestStateWorld();
  made.row.sharedDependencies[0].onCopy = SharedDependencyOnCopy.ASK;
  made.preview();
  return made;
};
const { mail, neighbour } = world();

const choice = (more: object) => ({ dependencyChoices: [more] });
const answer = (more: object) => ({
  answers: [{ component: 'api', name: 'PARTNER_URL', use: 'source', ...more }],
});
const version = (from: string) => ({
  versions: [{ component: 'api', ref: '7', from }],
});
const database = (more: object) => ({
  databases: [{ component: 'db', use: 'copy', ...more }],
});
const key = (use: string) => ({
  dataKeys: [{ component: 'api', name: 'KEY', use }],
});
const network = (mode: string) => ({ network: { mode } });

const WHICH = 'says which one, and the arguments show it';
const PLACE = 'where it goes is told apart, as its destination';

const VERSIONS: Fields = {
  versions: WHICH,
  'versions.component': WHICH,
  'versions.from': WHICH,
  'versions.ref': WHICH,
};
const CHOICES: Fields = {
  dependencyChoices: [{}, choice({ name: 'mail', applicationId: mail.id })],
  'dependencyChoices.name': [
    choice({ name: 'other', applicationId: mail.id }),
    choice({ name: 'mail', applicationId: mail.id }),
  ],
  'dependencyChoices.applicationId': [
    choice({ name: 'mail', applicationId: neighbour.id }),
    choice({ name: 'mail', applicationId: mail.id }),
  ],
  'dependencyChoices.address': [
    choice({ name: 'mail', applicationId: mail.id }),
    choice({ name: 'mail', address: 'mail.example.test' }),
  ],
  answers: [{}, answer({})],
  'answers.component': [answer({ component: 'umami' }), answer({})],
  'answers.name': [answer({ name: 'LOG_LEVEL' }), answer({})],
  'answers.use': [answer({ use: 'nothing' }), answer({})],
  'answers.value': 'the copy has a value of its own',
};
/** An instance given data of the original reaches nothing of it. */
const CUT_OFF: Fields = Object.fromEntries(
  Object.keys(CHOICES).map((name) => [
    name,
    'one with data of the original reaches nothing outside itself',
  ]),
);
const DATA: Fields = {
  confirm: 'a person types it, and the route compares it',
  withoutAnonymization: [{}, { withoutAnonymization: true }],
  uncheckedBackups: [{}, { uncheckedBackups: true }],
  stopOriginal: [{}, { stopOriginal: 5 }],
  dataKeys: [{}, key('original')],
  'dataKeys.component': WHICH,
  'dataKeys.name': WHICH,
  'dataKeys.use': [key('new'), key('original')],
  databases: [{}, database({ use: 'empty' })],
  'databases.component': WHICH,
  'databases.use': [database({ use: 'empty' }), database({})],
  'databases.confirm': 'the arguments show each choice in words, this included',
  'databases.from': 'the arguments show each choice in words, this included',
  'databases.fresh': 'the arguments show each choice in words, this included',
  'databases.artifactId': 'the arguments show when that backup was taken',
  'databases.at': 'the arguments show each choice in words, this included',
};
const MADE: Fields = {
  clusterId: PLACE,
  expiresAt: 'however long it lasts, it uses room until it ends',
  originKey: 'with one that is there nothing new is made, which is less',
  via: 'only shown beside it',
};
const NETWORK_BELOW: Fields = {
  'network.addresses': 'only with `listed`, which reaches no more than those',
  'network.addresses.address': 'as above',
  'network.addresses.ports': 'as above',
  'network.addresses.ports.port': 'as above',
  'network.addresses.ports.protocol': 'as above',
};
const COMPONENTS: Fields = {
  components: 'a group restarts, changes and removes nothing',
  'components.applicationId': WHICH,
  'components.name': 'only what the group calls it',
  sharedDependencies: 'only written down: nothing of it changes',
  'sharedDependencies.name': 'as above',
  'sharedDependencies.applicationId': 'as above',
  'sharedDependencies.address': 'as above',
  'sharedDependencies.onCopy': 'as above',
};
const LIMIT = 'a limit, which opens and removes nothing';
const CLONE: Fields = {
  name: 'only what the copy is called',
  projectId: PLACE,
  clusterId: PLACE,
};
const VOUCHED: Field = [{}, { dataChecked: true }];

const STACKS = '/projects/:projectId/stacks';
const STACK = `${STACKS}/:stackId`;
const INSTANCE = '/projects/:projectId/stack-instances/:instanceId';

const FIELDS: Record<string, Fields> = {
  [`POST ${STACKS}/import`]: {
    manifest: 'what it creates is told by its plan',
    clusterId: PLACE,
    planOnly: 'then nothing changes, and nobody is asked',
    values: 'only for the applications it creates',
    sharedDependencies: 'only written down',
    allowMasterPlacement: [{}, { allowMasterPlacement: true }],
  },
  [`POST ${STACKS}`]: { ...COMPONENTS, name: 'only what the group is called' },
  [`PATCH ${STACK}`]: { name: 'only what the group is called' },
  [`PUT ${STACK}/components`]: COMPONENTS,
  [`DELETE ${STACK}`]: { removeInstances: [{}, { removeInstances: ['a'] }] },
  [`POST ${STACK}/instances`]: {
    ...VERSIONS,
    'versions.from': [version('branch'), version('pull_request')],
    ...CHOICES,
    ...MADE,
    ...NETWORK_BELOW,
    network: [{}, network('closed')],
    'network.mode': [network('closed'), network('open')],
    signIn: [{}, { signIn: false }],
  },
  [`POST ${STACK}/instances/from-production`]: {
    ...VERSIONS,
    ...CUT_OFF,
    ...MADE,
    ...DATA,
    ...NETWORK_BELOW,
    network: 'always closed: another one is refused',
    'network.mode': 'as above',
    signIn: [{}, { signIn: false }],
  },
  [`PATCH ${INSTANCE}`]: {
    ...VERSIONS,
    versions: [{ expiresAt: '2027-02-01' }, version('branch')],
    expiresAt: [{ expiresAt: '2027-02-01' }, { expiresAt: '2027-01-01' }],
    dataChecked: VOUCHED,
    saveData: [{}, { saveData: true }],
  },
  [`POST ${INSTANCE}/retry`]: { dataChecked: VOUCHED },
  [`POST ${INSTANCE}/data/recreate`]: {},
  [`POST ${INSTANCE}/data/restore`]: {},
  [`POST ${INSTANCE}/recreate-from-production`]: DATA,
  [`POST ${INSTANCE}/sleep`]: {},
  [`POST ${INSTANCE}/wake`]: {},
  [`POST ${INSTANCE}/abandon`]: {},
  [`DELETE ${INSTANCE}`]: { lastBackup: [{}, { lastBackup: true }] },
  ['PUT /stack-instance-settings']: {
    perStack: LIMIT,
    perProject: LIMIT,
    perInstallation: LIMIT,
    cpuMillicores: LIMIT,
    memoryMi: LIMIT,
    storageMi: LIMIT,
    maxHours: LIMIT,
    diskMustHold: LIMIT,
    sleepAfterHours: 'said whatever it is: it counts for those there are too',
    openAddresses: [{}, { openAddresses: true }],
  },
  [`PUT ${STACK}/instance-defaults`]: {
    ...NETWORK_BELOW,
    hours: 'however long one lasts, it uses room until it ends',
    network: [{}, network('open')],
    'network.mode': [network('closed'), network('open')],
    signIn: [{}, { signIn: false }],
  },
  [`POST ${STACK}/clone`]: { ...VERSIONS, ...CHOICES, ...CLONE },
  [`POST ${STACK}/clone/from-production`]: {
    ...VERSIONS,
    ...CHOICES,
    ...CLONE,
    ...DATA,
  },
  [`POST ${STACK}/cloning/retry`]: { dataChecked: VOUCHED },
  [`POST ${STACK}/cloning/retry-from-production`]: DATA,
  [`DELETE ${STACK}/cloning`]: {},
  [`PUT ${STACK}/previews`]: {
    create: [{ comment: true }, { comment: true, create: true }],
    update: [{ comment: true }, { comment: true, update: true }],
    remove: [{ comment: true }, { comment: true, remove: true }],
    recreate: [{ comment: true }, { comment: true, recreate: true }],
    comment: [{ remove: true }, { remove: true, comment: true }],
    onForcePush: [{}, { onForcePush: 'recreate' }],
    hours: 'however long one lasts, it uses room until it ends',
    removeAfterHours: [{ remove: true }, { remove: true, removeAfterHours: 5 }],
    lastBackup: [{ remove: true }, { remove: true, lastBackup: true }],
    clusterId: PLACE,
    setUp: [{}, { setUp: ['api'] }],
    takeAway: [{}, { takeAway: ['api'] }],
    delivery: 'the repositories change either way',
    removes: 'only refuses more than was agreed to',
    'removes.repository': 'as above',
    'removes.number': 'as above',
  },
  [`POST ${STACK}/previews/pull-requests`]: {
    number: [{ number: 8 }, { number: 7 }],
    repository: WHICH,
    dataChecked: VOUCHED,
  },
  [`PUT ${STACK}/previews/forks`]: {
    clusterId: WHICH,
    delivery: 'the repositories change either way',
  },
  [`DELETE ${STACK}/previews/forks`]: {
    delivery: 'the repositories change either way',
  },
};

const actions = declsOf(
  StacksController,
  StackInstancesController,
  StackInstanceController,
  StackInstanceDefaultsController,
  StackInstanceSettingsController,
  StackClonesController,
  StackPreviewsController,
  StackForkPreviewsController,
);

describe('the fields an action of a stack takes', () => {
  it.each(actions.map((a) => [a.decl.action, a] as const))(
    'are each looked at by its risks, or known to change none: %s',
    (action, { prototype, handler }) => {
      const dto = takes(prototype, handler);
      expect(Object.keys(FIELDS[action]).sort()).toEqual(
        (dto ? fieldsOf(dto) : []).sort(),
      );
    },
  );

  const told = actions.flatMap(({ decl }) =>
    Object.entries(FIELDS[decl.action]).flatMap(([name, field]) =>
      typeof field === 'string' ? [] : [[decl.action, name, field] as const],
    ),
  );

  it.each(told)('%s tells by %s', async (action, _name, [one, other]) => {
    const { decl } = actions.find((a) => a.decl.action === action);
    const now = world();
    now.row.previews = { onForcePush: 'recreate' } as never;
    const [before, after] = [
      await now.risks(decl, one),
      await now.risks(decl, other),
    ];
    expect(before).toBeDefined();
    expect(after).toBeDefined();
    expect(after).not.toEqual(before);
  });
});
