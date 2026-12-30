jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { StackClonesController } from '../controllers/stack-clones.controller';
import { StackForkPreviewsController } from '../controllers/stack-fork-previews.controller';
import { StackInstanceDefaultsController } from '../controllers/stack-instance-defaults.controller';
import { StackInstanceController } from '../controllers/stack-instance.controller';
import { StackInstancesController } from '../controllers/stack-instances.controller';
import { StackPreviewsController } from '../controllers/stack-previews.controller';
import { StacksController } from '../controllers/stacks.controller';
import { StackInstanceState } from '../core/stack-instance-state.core';
import { SharedDependencyOnCopy } from '../entities/stack.entity';
import { PREVIEWS_OFF } from '../previews/stack-previews.core';
import { declsOf, requestStateWorld } from '../testing/request-state-world';

const decls = declsOf(
  StacksController,
  StackInstancesController,
  StackInstanceController,
  StackInstanceDefaultsController,
  StackClonesController,
  StackPreviewsController,
  StackForkPreviewsController,
).map(({ decl }) => decl);
const STACK = '/projects/:projectId/stacks/:stackId';
const INSTANCE = '/projects/:projectId/stack-instances/:instanceId';
const MAKES = `POST ${STACK}/instances`;
const CLONES = `POST ${STACK}/clone`;
const ASKS = `POST ${STACK}/previews/pull-requests`;
const SETS = `PUT ${STACK}/previews`;
const PATCHES = `PATCH ${INSTANCE}`;

type World = ReturnType<typeof requestStateWorld>;
type Stack = Parameters<typeof requestStateWorld>[0];

const declOf = (action: string) => decls.find((d) => d.action === action);
const said = async (world: World, action: string, body: unknown = {}) =>
  world.risks(declOf(action), body);
const codes = async (world: World, action: string, body?: unknown) =>
  (await said(world, action, body)).map((r) => r.code);
const lineOf = async (
  world: World,
  action: string,
  body: unknown,
  code: string,
) => (await said(world, action, body)).find((r) => r.code === code);

const RECREATE = { ...PREVIEWS_OFF, onForcePush: 'recreate' as const };
const FORKS = { clusterId: 'c2', by: 'u1', at: '2026-01-01' };
const OPEN = { signIn: false };
const ALONE: Stack = { sharedDependencies: [] };

describe('asking for the instance of a pull request', () => {
  const REWRITTEN = {
    code: 'data_deleted',
    message: 'If its history was rewritten, the data in it is deleted.',
    level: 'risk',
  };

  it('says that its data goes when the settings have it so and there is one', async () => {
    const world = requestStateWorld({ previews: RECREATE });
    expect(await codes(world, ASKS, { number: 7 })).not.toContain(
      'data_deleted',
    );
    world.preview();
    expect(await said(world, ASKS, { number: 7 })).toContainEqual(REWRITTEN);
    // Its number may come as text, and still counts as one.
    expect(await said(world, ASKS, { number: '7' })).toContainEqual(REWRITTEN);
    expect(await codes(world, ASKS, { number: 77 })).not.toContain(
      'data_deleted',
    );
  });

  it('does not when the data is kept', async () => {
    const keeps = requestStateWorld({ previews: PREVIEWS_OFF });
    keeps.preview();
    expect(await codes(keeps, ASKS, { number: 7 })).not.toContain(
      'data_deleted',
    );
    const held = requestStateWorld({ previews: RECREATE });
    held.preview({ realData: { generation: 1 } as never });
    expect(await codes(held, ASKS, { number: 7 })).not.toContain(
      'data_deleted',
    );
  });

  it('does not when somebody says the data is good, and is asked again once anything ran on it', async () => {
    const world = requestStateWorld({ previews: RECREATE });
    world.preview({ state: StackInstanceState.NEEDS_CHECK, generation: 4 });
    const body = { number: 7, dataChecked: true };
    expect(await said(world, ASKS, body)).toContainEqual({
      code: 'data_not_checked',
      message:
        'You say its data is good. Flui cannot check it, and runs the last commit on it, migrations included.',
      level: 'risk',
    });
    expect(await codes(world, ASKS, body)).not.toContain('data_deleted');
    expect(await codes(world, ASKS, { number: 7 })).toContain('data_deleted');
    for (const [action, asked] of [
      [ASKS, body],
      [`POST ${INSTANCE}/retry`, { dataChecked: true }],
      [PATCHES, { versions: [], dataChecked: true }],
    ] as const) {
      world.tables.instances[0].generation = 4;
      const before = await world.taken(action, asked);
      expect(await world.taken(action, asked)).toEqual(before);
      world.tables.instances[0].generation = 5;
      expect(await world.taken(action, asked)).not.toEqual(before);
    }
  });

  it('is asked again once it would be somewhere else', async () => {
    const world = requestStateWorld({ previews: PREVIEWS_OFF });
    const before = await world.taken(ASKS, { number: 7 });
    world.row.previews = { ...PREVIEWS_OFF, clusterId: 'c2' };
    expect(await world.taken(ASKS, { number: 7 })).not.toEqual(before);
  });

  it('says whose code may run where forks are allowed', async () => {
    const line = {
      code: 'code_of_anybody',
      message:
        'If it comes from a fork, code of its author runs on the cluster set for forks.',
      level: 'risk',
    };
    expect(
      await said(requestStateWorld({ forkPreviews: FORKS }), ASKS, {
        number: 7,
      }),
    ).toContainEqual(line);
    expect(await codes(requestStateWorld(), ASKS, { number: 7 })).not.toContain(
      'code_of_anybody',
    );
  });

  it('has a sentence that does not promise the data stays', () => {
    expect(declOf(ASKS).consequence).toContain(
      'its data is deleted when its history was rewritten',
    );
  });
});

describe('moving the end of an instance', () => {
  it('says that it goes sooner, with its data', async () => {
    const world = requestStateWorld();
    world.preview();
    expect(await said(world, PATCHES, { expiresAt: '2027-01-09' })).toEqual([
      {
        code: 'data_deleted',
        message: 'It is deleted with its data on 2027-01-09 00:00:00 UTC.',
        level: 'risk',
      },
    ]);
    expect(
      await said(world, PATCHES, { expiresAt: '2027-01-12T08:30:00Z' }),
    ).toEqual([
      {
        code: 'new_end',
        // That of a closed pull request may go before.
        message: 'Its end moves to 2027-01-12 08:30:00 UTC.',
        level: 'note',
      },
    ]);
  });

  it('says so only as far as a last backup lets it', async () => {
    const at = async (previews: object, more: object = {}) => {
      const world = requestStateWorld({
        previews: { ...PREVIEWS_OFF, ...previews },
      });
      world.preview(more);
      return (await said(world, PATCHES, { expiresAt: '2027-01-09' }))[0];
    };
    expect(await at({ lastBackup: true })).toEqual({
      code: 'data_deleted',
      message:
        'It is deleted on 2027-01-09 00:00:00 UTC. PostgreSQL and MariaDB are backed up first where they can be; the rest of its data is lost.',
      level: 'risk',
    });
    const lost = 'It is deleted with its data on';
    expect((await at({ lastBackup: false })).message).toContain(lost);
    // One made by hand is not backed up at its end.
    expect(
      (await at({ lastBackup: true }, { originKey: 'by-hand' })).message,
    ).toContain(lost);
  });

  it('is asked again once the end is another', async () => {
    const world = requestStateWorld();
    world.preview();
    const body = { expiresAt: '2027-01-09' };
    const before = await world.taken(PATCHES, body);
    world.tables.instances[0].expiresAt = new Date('2027-01-08T00:00:00Z');
    expect(await world.taken(PATCHES, body)).not.toEqual(before);
  });

  it('says what saving its data first does', async () => {
    const world = requestStateWorld();
    world.preview();
    const line = {
      code: 'stops_while_saved',
      message:
        'It stops while its data is saved. An earlier save of it is replaced.',
      level: 'risk',
    };
    expect(
      await said(world, PATCHES, { versions: [], saveData: true }),
    ).toContainEqual(line);
    expect(
      await codes(world, PATCHES, { versions: [], saveData: false }),
    ).not.toContain('stops_while_saved');
  });
});

describe('a copy without data', () => {
  const MAIL =
    'It uses "mail" together with the original, and can change its data.';

  it.each([MAKES, CLONES, `${CLONES}/from-production`, ASKS])(
    'says what it uses together with the original: %s',
    async (action) => {
      expect(
        await lineOf(requestStateWorld(), action, {}, 'shares_with_original'),
      ).toEqual({
        code: 'shares_with_original',
        message: MAIL,
        level: 'risk',
      });
      expect(await codes(requestStateWorld(ALONE), action)).not.toContain(
        'shares_with_original',
      );
    },
  );

  it('does not of an instance with data, which reaches none of it', async () => {
    expect(
      await codes(requestStateWorld(), `${MAKES}/from-production`),
    ).not.toContain('shares_with_original');
  });

  it('goes by what was chosen in its place, as the plan does', async () => {
    const asks = () => {
      const world = requestStateWorld();
      world.row.sharedDependencies[0].onCopy = SharedDependencyOnCopy.ASK;
      return world;
    };
    const choose = (applicationId: string) => ({
      dependencyChoices: [{ name: 'mail', applicationId }],
    });
    const world = asks();
    expect(await codes(world, MAKES, choose(world.neighbour.id))).not.toContain(
      'shares_with_original',
    );
    expect(await codes(world, MAKES, choose(world.mail.id))).toContain(
      'shares_with_original',
    );
  });

  it('names an address of the original it was told to use too', async () => {
    const answers = [{ component: 'api', name: 'PARTNER_URL', use: 'source' }];
    const line = await lineOf(
      requestStateWorld(ALONE),
      CLONES,
      { answers },
      'shares_with_original',
    );
    expect(line.message).toContain('"PARTNER_URL" of "api"');
    expect(await codes(requestStateWorld(ALONE), CLONES)).not.toContain(
      'shares_with_original',
    );
  });

  it('says that it is given a key of the original', async () => {
    const answers = [{ component: 'api', name: 'STRIPE_KEY', use: 'source' }];
    expect(await codes(requestStateWorld(ALONE), CLONES, { answers })).toEqual(
      expect.arrayContaining(['keys_copied']),
    );
    // Then its network is closed, whatever the stack says.
    expect(
      await codes(requestStateWorld(ALONE), MAKES, { answers }),
    ).not.toContain('reaches_the_internet');
  });

  it('says whether it reaches the internet, by what it will be made with', async () => {
    const REACHES = 'reaches_the_internet';
    const levelOf = async (body: object) =>
      (await lineOf(requestStateWorld(), MAKES, body, REACHES)).level;
    // As every one does, unless it is asked for.
    expect(await levelOf({})).toBe('note');
    expect(await levelOf({ network: { mode: 'open' } })).toBe('risk');
    const closed = { network: { mode: 'closed' } };
    expect(await codes(requestStateWorld(), MAKES)).toContain(REACHES);
    expect(await codes(requestStateWorld(), MAKES, closed)).not.toContain(
      REACHES,
    );
    const shut = requestStateWorld({
      instanceDefaults: { network: { mode: 'closed' } },
    });
    expect(await codes(shut, MAKES)).not.toContain(REACHES);
    expect(await codes(shut, MAKES, { network: { mode: 'open' } })).toContain(
      REACHES,
    );
    const pulled = { versions: [{ component: 'api', from: 'pull_request' }] };
    expect(await codes(requestStateWorld(), MAKES, pulled)).not.toContain(
      REACHES,
    );
  });

  it('is open to anybody when only its stack says so', async () => {
    const opens = { ...ALONE, instanceDefaults: OPEN };
    expect(await codes(requestStateWorld(opens), MAKES)).toContain(
      'open_to_anybody',
    );
    expect(
      await codes(requestStateWorld(opens), MAKES, { signIn: true }),
    ).not.toContain('open_to_anybody');
    expect(
      await codes(requestStateWorld({ instanceDefaults: OPEN }), MAKES),
    ).not.toContain('open_to_anybody');
  });
});

describe('what the next instances start from', () => {
  const SETS_DEFAULTS = `PUT ${STACK}/instance-defaults`;
  const of = (before: string | null, after: string | null) =>
    lineOf(
      requestStateWorld({
        instanceDefaults: before
          ? { network: { mode: before as 'open' } }
          : null,
      }),
      SETS_DEFAULTS,
      after ? { network: { mode: after } } : {},
      'reaches_the_internet',
    );

  it('says that they will reach the internet, once they did not', async () => {
    for (const before of ['closed', 'listed', null]) {
      const line = await of(before, 'open');
      expect(line.level).toBe('risk');
      expect(line.message).toContain('pull requests too');
    }
    for (const before of ['closed', 'listed']) {
      const line = await of(before, null);
      expect(line.level).toBe('risk');
      expect(line.message).toContain('except those of pull requests');
    }
  });

  it.each([
    ['open', 'open'],
    ['open', null],
    [null, null],
    ['open', 'closed'],
    [null, 'listed'],
    ['closed', 'listed'],
  ])('says nothing of it from %s to %s', async (before, after) => {
    expect(await of(before, after)).toBeUndefined();
  });

  it('is asked again once they start from something else', async () => {
    const world = requestStateWorld();
    const before = await world.taken(SETS_DEFAULTS, {});
    world.row.instanceDefaults = { network: { mode: 'closed' } };
    expect(await world.taken(SETS_DEFAULTS, {})).not.toEqual(before);
  });
});

describe('the settings of the previews', () => {
  const remove = (world: World, more: object = {}) =>
    lineOf(world, SETS, { remove: true, ...more }, 'instances_deleted');
  const kept = { ...PREVIEWS_OFF, remove: true };

  it('says of the last backup what it will be, not what the body holds', async () => {
    const had = () =>
      requestStateWorld({ previews: { ...kept, lastBackup: true } });
    for (const line of [
      await remove(had()),
      await remove(requestStateWorld(), { lastBackup: true }),
    ]) {
      expect(line.message).toContain('are backed up');
      expect(line.message).toContain('some go without a backup');
    }
    for (const line of [
      await remove(had(), { lastBackup: false }),
      await remove(requestStateWorld()),
    ]) {
      expect(line.message).not.toContain('backed up');
    }
  });

  it('says so too where only the end of an instance removes it', async () => {
    const world = requestStateWorld({
      previews: { ...kept, lastBackup: true },
    });
    expect(await codes(world, SETS, { create: true })).toContain(
      'backed_up_first',
    );
    expect(
      await codes(requestStateWorld(), SETS, { create: true }),
    ).not.toContain('backed_up_first');
  });

  describe('once the last backups are turned off', () => {
    const LOST = {
      code: 'instances_deleted',
      message:
        'Instances past their end whose last backup has not begun are deleted now, without it.',
      level: 'risk',
    };
    const CALM = 'stay until they end';
    const PAST = new Date(Date.now() - 60_000);
    const having = (more?: object, previews: object = {}) => {
      const world = requestStateWorld({
        previews: { ...kept, lastBackup: true, ...previews },
      });
      if (more) world.preview({ expiresAt: PAST, ...more });
      return world;
    };
    const wordsOf = async (world: World, body: object) =>
      JSON.stringify(await said(world, SETS, body));

    it.each([[{}], [{ create: true, lastBackup: false }]])(
      'says which instances go at once: %j',
      async (body) => {
        const world = having({ dataWanted: { heldUpSince: 'x' } });
        const all = await said(world, SETS, body);
        expect(all[0]).toEqual(LOST);
        expect(JSON.stringify(all)).not.toContain(CALM);
      },
    );

    it('says that the others stay', async () => {
      const at = new Date().toISOString();
      const calm = [
        having(),
        having({ expiresAt: new Date(Date.now() + 60_000) }),
        // What was begun goes on, and one that could not be woken stays too.
        having({ asleep: { forLastBackup: { at, reason: 'No room.' } } }),
        having({ dataWanted: { leaves: { at, by: 'u1', auto: true } } }),
        // Somebody asked to remove it with a backup, before its end came.
        having({
          state: StackInstanceState.READY,
          dataWanted: { leaves: { at: '2026-01-01T00:00:00Z', by: 'u1' } },
        }),
        // Its backup failed: it waits for a person, whatever is saved.
        having({ cleaningSince: PAST }),
        having({}, { lastBackup: false }),
      ];
      for (const world of calm) {
        const words = await wordsOf(world, {});
        expect(words).toContain(CALM);
        expect(words).not.toContain('are deleted now');
      }
      expect(await said(having({}), SETS, { create: true })).not.toContainEqual(
        LOST,
      );
    });

    it('says that the others go without one', async () => {
      const line = {
        code: 'no_last_backup',
        message: 'They go without a last backup.',
        level: 'note',
      };
      for (const body of [{}, { create: true, lastBackup: false }]) {
        expect(await said(having(), SETS, body)).toContainEqual(line);
      }
      expect(await said(having({}), SETS, {})).toContainEqual({
        ...line,
        message: 'The others go without a last backup.',
      });
      const never = having(undefined, { lastBackup: false });
      expect(await codes(never, SETS, {})).not.toContain('no_last_backup');
      expect(await codes(having(), SETS, { create: true })).not.toContain(
        'no_last_backup',
      );
      // Said by the line of what goes.
      expect(
        await codes(having(), SETS, { remove: true, lastBackup: false }),
      ).not.toContain('no_last_backup');
    });

    it('is asked again when one is kept so meanwhile', async () => {
      const world = having();
      const before = await world.taken(SETS, {});
      world.preview({ expiresAt: PAST });
      expect(await world.taken(SETS, {})).not.toEqual(before);
    });

    it('has whole words that say so too', () => {
      const { consequence, everyTime } = declOf(SETS);
      for (const words of [consequence, everyTime.consequence]) {
        expect(words).toContain('whose last backup has not begun');
      }
    });
  });

  it('says the wait there will be', async () => {
    const had = () =>
      requestStateWorld({ previews: { ...kept, removeAfterHours: 24 } });
    expect((await remove(had())).message).toContain('closed for 24 hours');
    expect((await remove(had(), { removeAfterHours: 1 })).message).toContain(
      'closed for 1 hour ',
    );
    expect(
      (await remove(had(), { removeAfterHours: 0 })).message,
    ).not.toContain('hour');
    expect((await remove(requestStateWorld())).message).not.toContain('hour');
  });

  it('says who reads the addresses, and that they can come in', async () => {
    const body = { create: true, comment: true };
    const opens = () => requestStateWorld({ ...ALONE, instanceDefaults: OPEN });
    const line = {
      code: 'addresses_in_comments',
      message:
        'Anybody who has the address can open them without signing in. Whoever can read the repository reads it in the comments.',
      level: 'risk',
    };
    // One line, that says both.
    expect(await said(opens(), SETS, body)).toContainEqual(line);
    expect(await codes(opens(), SETS, body)).not.toContain('open_to_anybody');
    const quiet = await codes(opens(), SETS, { create: true });
    expect(quiet).toContain('open_to_anybody');
    expect(quiet).not.toContain('addresses_in_comments');
    // Sharing an application, they ask for a sign-in.
    const shares = requestStateWorld({ instanceDefaults: OPEN });
    expect(await codes(shares, SETS, { create: true })).not.toContain(
      'open_to_anybody',
    );
    const signsIn = await lineOf(
      requestStateWorld(ALONE),
      SETS,
      body,
      'addresses_in_comments',
    );
    expect(signsIn.level).toBe('note');
    expect(signsIn.message).not.toContain('without signing in');
    // One that was made open stays so.
    const there = requestStateWorld(ALONE);
    there.preview({ settings: { signIn: false } });
    expect(await said(there, SETS, { comment: true })).toContainEqual(line);
  });

  it('says that a rewritten history costs data also with everything else off', async () => {
    const body = { onForcePush: 'recreate' };
    expect(await codes(requestStateWorld(), SETS, body)).toContain(
      'data_deleted',
    );
  });

  it('counts the pull requests of forks, once they are allowed', async () => {
    const forks = requestStateWorld({ forkPreviews: FORKS });
    expect(await codes(forks, SETS, { create: true })).toContain(
      'code_of_anybody',
    );
    expect(await codes(forks, SETS, { remove: true })).not.toContain(
      'code_of_anybody',
    );
  });

  it('says what the instances use of the original and reach', async () => {
    const line = await lineOf(
      requestStateWorld(),
      SETS,
      { create: true },
      'shares_with_original',
    );
    expect(line.message).toMatch(/^They use "mail" together/);
    const out = requestStateWorld({
      instanceDefaults: { network: { mode: 'open' } },
    });
    expect(await codes(out, SETS, { recreate: true })).toContain(
      'reaches_the_internet',
    );
    expect(await codes(out, SETS, { remove: true })).not.toContain(
      'reaches_the_internet',
    );
  });
});

describe('a server that may be added, and paid for', () => {
  it.each([
    MAKES,
    `${MAKES}/from-production`,
    CLONES,
    `${CLONES}/from-production`,
    ASKS,
    `POST ${INSTANCE}/retry`,
    `POST ${INSTANCE}/data/recreate`,
    `POST ${INSTANCE}/data/restore`,
    `POST ${INSTANCE}/recreate-from-production`,
    `POST ${STACK}/cloning/retry`,
    `POST ${STACK}/cloning/retry-from-production`,
    'POST /projects/:projectId/stacks/import',
  ])('is said of %s', async (action) => {
    const line = await lineOf(
      requestStateWorld(),
      action,
      {},
      'may_add_a_server',
    );
    expect(line.message).toContain('a server may be added, and paid for');
    expect(line.level).toBe('note');
  });

  it('is said of the previews that make instances, and of new versions', async () => {
    const world = requestStateWorld();
    world.preview();
    const may = 'may_add_a_server';
    expect(await codes(world, SETS, { create: true })).toContain(may);
    expect(await codes(world, SETS, { remove: true })).not.toContain(may);
    expect(await codes(world, PATCHES, { versions: [] })).toContain(may);
    expect(
      await codes(world, PATCHES, { expiresAt: '2027-02-01' }),
    ).not.toContain(may);
  });
});

describe('stopping the pull requests of other repositories', () => {
  const STOPS = `DELETE ${STACK}/previews/forks`;
  it('says that closing one removes it only when it does', async () => {
    const of = async (remove: boolean) =>
      (
        await said(
          requestStateWorld({ previews: { ...PREVIEWS_OFF, remove } }),
          STOPS,
        )
      )[0].message;
    const stay = 'No new ones from now on. The instances there are stay until ';
    expect(await of(false)).toBe(`${stay}their end.`);
    expect(await of(true)).toBe(
      `${stay}their end, or until their pull request is closed.`,
    );
  });
});

describe('an import', () => {
  it('says when applications may run beside the control panel', async () => {
    const IMPORTS = 'POST /projects/:projectId/stacks/import';
    const world = requestStateWorld();
    expect(
      await codes(world, IMPORTS, { allowMasterPlacement: true }),
    ).toContain('on_the_control_server');
    expect(await codes(world, IMPORTS)).not.toContain('on_the_control_server');
  });
});

describe('data that starts empty', () => {
  const empty = [
    { component: 'db', use: 'empty' },
    { component: 'cache', use: 'empty' },
  ];
  const ON = [
    `${MAKES}/from-production`,
    `${CLONES}/from-production`,
    `POST ${INSTANCE}/recreate-from-production`,
    `POST ${STACK}/cloning/retry-from-production`,
  ];

  it.each(ON)('is not said to be copied: %s', async (action) => {
    const of = (databases: object[], more = {}) =>
      codes(requestStateWorld(), action, { databases, ...more });
    const none = await of(empty, {
      withoutAnonymization: true,
      uncheckedBackups: true,
    });
    expect(none).toContain('starts_empty');
    for (const code of [
      'data_copied',
      'data_copied_as_it_is',
      'backup_not_checked',
    ]) {
      expect(none).not.toContain(code);
    }
    const some = await of([...empty, { component: 'x', use: 'copy' }]);
    expect(some).toContain('data_copied');
    expect(some).not.toContain('starts_empty');
    expect(await of([])).toContain('data_copied');
  });

  it('goes by what was asked before where a copy is tried again without saying', async () => {
    const again = (databases: object[] | undefined) =>
      codes(
        requestStateWorld({ cloning: { realData: { databases } } as never }),
        ON[3],
      );
    expect(await again(empty)).toContain('starts_empty');
    expect(await again(empty)).not.toContain('data_copied');
    expect(await again([{ component: 'x', use: 'copy' }])).toContain(
      'data_copied',
    );
    expect(await again(undefined)).toContain('data_copied');
  });
});

describe('what is there', () => {
  const DEPENDS: Array<[string, unknown]> = [
    [MAKES, {}],
    [CLONES, {}],
    [`${CLONES}/from-production`, {}],
    [ASKS, { number: 7 }],
    [SETS, { create: true }],
    [SETS, { remove: true }],
    [SETS, {}],
    [PATCHES, { expiresAt: '2027-02-01' }],
    [`PUT ${STACK}/instance-defaults`, {}],
    [`DELETE ${STACK}/previews/forks`, {}],
  ];

  it.each(DEPENDS)(
    'when not read, leaves the risks out, and nothing calms: %s %j',
    (action, body) => {
      expect(declOf(action).risks).toBeDefined();
      expect(() => declOf(action).risks(body, [])).toThrow('not read');
    },
  );

  it.each(DEPENDS)(
    'is not made up, and otherwise is part of what a yes covers: %s %j',
    async (action, body) => {
      const world = requestStateWorld();
      world.preview();
      const before = await world.taken(action, body);
      const last = before.at(-1);
      expect(last).toMatch(/^as it is /);
      world.reader.rows = async () => {
        throw new Error('down');
      };
      world.db.query = async () => {
        throw new Error('down');
      };
      expect(await world.states.of(action, {}, body)).toBeUndefined();
    },
  );

  it('is nothing of a stack of another project', async () => {
    const world = requestStateWorld();
    const elsewhere = { projectId: world.neighbour.id, stackId: world.row.id };
    expect(await world.states.of(CLONES, elsewhere, {})).toBeUndefined();
  });
});
