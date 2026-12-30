jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import 'reflect-metadata';
import { HttpException } from '@nestjs/common';
import { chatActionRequest } from '../assistant/services/action-cycle-reach';
import { approvalRequiredResult } from '../mcp/tools/mcp-tool.util';
import { StackClonesController } from '../stacks/controllers/stack-clones.controller';
import { StackInstancesController } from '../stacks/controllers/stack-instances.controller';
import { StackPreviewsController } from '../stacks/controllers/stack-previews.controller';
import { PROJECT, STACK_ID, unseal } from '../stacks/testing/stack-copy-rows';
import { copyWorld } from '../stacks/testing/stack-copy-world';
import { ACTION_CYCLE_KEY, ActionCycleDecl } from './action-cycle.decorator';
import { readProposalRefusal } from './action-cycle.core';
import { readTold, toldOf } from './action-risks.core';
import { ActionSubjectNames } from './action-subject-names';
import { CommandTargetService } from './commands/command-target.service';
import { changedSince, shownParameters } from './commands/command.core';
import { StackStateReader } from './stack-state.reader';
import { toRequestDto } from './dto/action-request.dto';
import type { ActionProposalEntity } from './entities/action-proposal.entity';
import { buildCycle } from './testing/cycle.harness-spec';

const id = (n: number) => `0b0c0d0e-0000-4000-8000-00000000000${n}`;
const [LAB, MILAN, PARIS] = [3, 4, 5].map(id);
const [STACK, SHOP] = [STACK_ID, PROJECT];
const NAMES = [
  { id: MILAN, name: 'milan' },
  { id: PARIS, name: 'paris' },
  { id: SHOP, name: 'Shop — live' },
  { id: LAB, name: 'Lab' },
];

const declOf = (handler: object): ActionCycleDecl =>
  Reflect.getMetadata(ACTION_CYCLE_KEY, handler);
const { create, createWithData } = StackInstancesController.prototype;
const clones = StackClonesController.prototype;
const previews = StackPreviewsController.prototype;

/** Everything real but the database, which holds one stack of project Shop on milan. */
async function asked(
  handler: object,
  body: object,
  {
    query = {},
    there = {},
    live = [],
    isUnread = false,
  }: {
    query?: object;
    there?: object;
    live?: object[];
    isUnread?: boolean;
  } = {},
) {
  const decl = declOf(handler);
  const db = {
    query: async (sql: string, args: unknown[] = []) => {
      if (sql.includes('UNION'))
        return NAMES.filter((n) => args.includes(n.id));
      if (sql.includes('FROM "stack_instances"')) return live;
      if (sql.includes('AS defaults')) {
        return [
          {
            id: STACK,
            projectId: SHOP,
            clusterId: MILAN,
            previews: { onForcePush: 'recreate' },
            forks: false,
            defaults: null,
            ...there,
          },
        ];
      }
      if (sql.includes('AS "stackId"')) {
        return [
          {
            stackId: STACK,
            from: MILAN,
            to: MILAN,
            projectId: SHOP,
            fromProject: SHOP,
            ...there,
          },
        ];
      }
      if (sql.includes('AS "clusterName"')) {
        return [
          {
            id: STACK,
            name: 'web — shop',
            clusterId: MILAN,
            clusterName: 'milan',
            projectId: SHOP,
            projectName: 'Shop — live',
          },
        ];
      }
      return [];
    },
  };
  const { reader, tables } = copyWorld();
  tables.stacks[0].sharedDependencies = [];
  if (isUnread) {
    reader.rows = async () => {
      throw new Error('down');
    };
  }
  const subjectNames = new ActionSubjectNames(
    db as never,
    new StackStateReader(db as never, reader, { decrypt: unseal } as never),
  );
  const targets = new CommandTargetService(db as never, subjectNames);
  const cycle = buildCycle({
    subjectNames,
    targets,
  });
  const refused: HttpException = await cycle.service
    .authorize({
      decl,
      ownerUserId: 'u1',
      keyId: 'k1',
      method: 'POST',
      path: '/x',
      params: { projectId: SHOP, stackId: STACK },
      query: query as Record<string, unknown>,
      body,
    })
    .then(
      () => undefined,
      (error) => error,
    );
  const row = cycle.proposals.rows[0] as ActionProposalEntity;
  const refusal = readProposalRefusal(refused.getResponse());
  return {
    row,
    refusal,
    dto: toRequestDto(row),
    now: () =>
      targets.read(decl.action, {
        params: { projectId: SHOP, stackId: STACK },
        query: {},
        body,
      }),
  };
}

const codes = ({ dto }: { dto: { risks?: { code: string }[] } }) =>
  dto.risks?.map((r) => r.code);

const GROWS = 'may_add_a_server';
const PLAIN = ['reaches_the_internet', GROWS, 'uses_room'];

describe('what a person is told of a request', () => {
  it('comes from the body the route reads, not from a query that says otherwise', async () => {
    const said = await asked(
      create,
      { signIn: false },
      { query: { signIn: 'true' } },
    );
    expect(codes(said)).toEqual(['open_to_anybody', ...PLAIN]);
    expect(said.dto.parameters).toEqual([
      { name: 'signIn', value: 'true', in: 'query' },
      { name: 'signIn', value: 'false', in: 'body' },
    ]);
  });

  it('is not invented by the query either', async () => {
    const said = await asked(
      createWithData,
      { withoutAnonymization: false },
      { query: { withoutAnonymization: 'true', signIn: 'false' } },
    );
    expect(codes(said)).toEqual(['data_copied', GROWS]);
  });

  it('is not changed by a field of the same name further down', async () => {
    const hidden = await asked(create, { signIn: false, x: { signIn: true } });
    expect(codes(hidden)).toEqual(['open_to_anybody', ...PLAIN]);
    const invented = await asked(create, {
      signIn: true,
      x: { signIn: false },
    });
    expect(codes(invented)).toEqual(PLAIN);
  });

  it('is whole behind as many useless fields as one likes', async () => {
    const junk = Object.fromEntries(
      Array.from({ length: 23 }, (_, i) => [`a${i}`, i]),
    );
    const said = await asked(createWithData, {
      ...junk,
      b: 1,
      withoutAnonymization: true,
    });
    expect(said.dto.parameters.map((p) => p.name)).not.toContain(
      'withoutAnonymization',
    );
    expect(codes(said)).toEqual(['data_copied_as_it_is', GROWS]);
  });

  it('tells a choice Flui wrote from an argument that only looks like one', async () => {
    const fake = { 'databases.vault': 'starts empty' };
    const said = await asked(
      createWithData,
      {
        ...fake,
        databases: [{ component: 'vault', use: 'copy', confirm: 'secrets' }],
      },
      { query: { ...fake, databases: [{ component: 'vault', use: 'empty' }] } },
    );
    const of = said.dto.parameters.filter((p) => p.name === 'databases.vault');
    expect(of.map((p) => [p.in, p.choice, p.value])).toEqual([
      ['query', undefined, 'starts empty'],
      ['body', undefined, 'starts empty'],
      [
        'body',
        true,
        'copied as it is now, every secret in it included, which whoever may use the copy can read',
      ],
    ]);
  });

  it('says where a copy goes, and first of all when that is somewhere else', async () => {
    const there = {
      project: 'Shop — live',
      cluster: 'milan',
      sameAsOriginal: true,
    };
    const stays = await asked(clones.create, { name: 'two' });
    expect(stays.dto.destination).toEqual(there);
    expect(codes(stays)).not.toContain('goes_elsewhere');

    const empty = [{ component: 'db', use: 'empty' }];
    const cases: [object, object, string, string][] = [
      [create, { clusterId: PARIS }, 'Shop — live', 'paris'],
      [
        createWithData,
        { clusterId: PARIS, databases: empty },
        'Shop — live',
        'paris',
      ],
      [clones.create, { name: 'two', projectId: LAB }, 'Lab', 'milan'],
      [
        clones.createWithData,
        { name: 'two', projectId: LAB, clusterId: PARIS, databases: empty },
        'Lab',
        'paris',
      ],
    ];
    for (const [handler, body, project, cluster] of cases) {
      const { dto } = await asked(handler, body);
      expect(dto.destination).toEqual({
        project,
        cluster,
        sameAsOriginal: false,
      });
      expect(dto.risks[0]).toEqual({
        code: 'goes_elsewhere',
        message: `It goes to project "${project}", on cluster "${cluster}", not where the original is.`,
        level: 'risk',
      });
      expect(dto.consequence).toContain(`on cluster "${cluster}"`);
    }
  });

  it('says what is deleted before where it goes', async () => {
    const { dto } = await asked(previews.set, {
      create: true,
      remove: true,
      onForcePush: 'recreate',
      clusterId: PARIS,
    });
    expect(codes({ dto }).slice(0, 3)).toEqual([
      'instances_deleted',
      'data_deleted',
      'goes_elsewhere',
    ]);
  });

  it('says where the instances of pull requests will go', async () => {
    const away = await asked(previews.set, { create: true, clusterId: PARIS });
    expect(away.dto.destination.cluster).toBe('paris');
    expect(away.dto.risks[0].message).toMatch(/^They go to project .*"paris"/);
    expect(away.dto.consequence).toContain('They go to project');
    const settled = await asked(
      previews.ask,
      { number: 7, clusterId: MILAN },
      { there: { to: PARIS } },
    );
    expect(settled.dto.destination).toMatchObject({
      cluster: 'paris',
      sameAsOriginal: false,
    });
    const off = await asked(previews.set, { update: true, clusterId: PARIS });
    expect(off.dto.destination).toBeUndefined();
  });

  it('says where the instance of a pull request is, once there is one', async () => {
    const at = (clusterId: string, repository = 'acme/shop') => ({
      id: STACK,
      clusterId,
      versions: [],
      origin: { pullRequest: { repository, number: 7 } },
    });
    const place = async (there: object, live: object[], more = {}) =>
      (await asked(previews.ask, { number: 7, ...more }, { there, live })).dto
        .destination?.cluster;
    // Moved in the settings since, or of another repository: it stays where it is.
    expect(await place({ to: MILAN }, [at(PARIS)])).toBe('paris');
    expect(await place({ forks: true }, [at(PARIS)])).toBe('paris');
    expect(
      await place({ forks: true }, [at(PARIS)], { repository: 'ACME/shop' }),
    ).toBe('paris');
    // Nobody can tell which it will be.
    expect(await place({ forks: true }, [])).toBeUndefined();
    expect(await place({}, [at(PARIS)], { repository: 'acme/web' })).toBe(
      undefined,
    );
    expect(await place({}, [at(PARIS), at(MILAN, 'acme/web')])).toBeUndefined();
  });

  it('is part of what they agree to, and no longer holds once it is not so', async () => {
    const live: { realData: object | null; versions: object[] }[] = [];
    const { row, dto, now } = await asked(
      previews.ask,
      { number: 7 },
      { live },
    );
    expect(codes({ dto })).not.toContain('data_deleted');
    expect(changedSince(row.target, await now())).toBeUndefined();
    live.push({ realData: null, versions: [] });
    expect(changedSince(row.target, await now())).toBe(
      'what goes with it is not the same',
    );
  });

  it('is asked with the whole words, and no risks, when what is there cannot be read', async () => {
    const { dto } = await asked(create, {}, { isUnread: true });
    expect(dto.risks).toBeUndefined();
    expect(dto.consequence).toContain('uses room on the cluster');
  });

  it('does not say whether it is elsewhere once the original is gone', async () => {
    const { dto } = await asked(
      clones.copyDataAgain,
      {},
      { there: { from: null, stackId: null, fromProject: null } },
    );
    expect(dto.destination.sameAsOriginal).toBeNull();
    expect(codes({ dto })).not.toContain('goes_elsewhere');
  });

  it('gives the end of the sentence apart, whatever the names hold', async () => {
    const { dto } = await asked(clones.create, { name: 'a — b' });
    expect(dto.clause).toMatch(/^called "a — b", in project "Shop — live"/);
    expect(dto.sentence).toBe(
      `make permanent copies of stack web — shop — ${dto.clause}`,
    );
  });

  it('is stored, and is the same in the chat, over MCP and in the register', async () => {
    const { row, refusal, dto } = await asked(createWithData, {
      databases: [{ component: 'db', use: 'empty' }],
      clusterId: PARIS,
    });
    const { clause, risks, destination } = dto;
    expect(risks.length).toBeGreaterThan(1);
    expect(row.requester.told).toEqual({ clause, risks, destination });
    expect(chatActionRequest(refusal)).toMatchObject({
      clause,
      risks,
      destination,
      parameters: dto.parameters,
    });
    const { content } = approvalRequiredResult(refusal, 'https://x.test');
    expect(JSON.parse((content[1] as { text: string }).text)).toMatchObject({
      clause,
      risks,
      destination,
    });
  });
});

describe('an action that declares no risks', () => {
  it('says so by leaving them out, also of a request stored before there were any', () => {
    expect(toldOf({}, {}).risks).toBeUndefined();
    expect(toldOf({ risks: () => [] }, {}).risks).toEqual([]);
    const fails = () => {
      throw new Error('not that shape');
    };
    expect(toldOf({ risks: fails, clause: fails }, {})).toEqual({});
    expect(readTold(undefined)).toEqual({});
  });

  it('reads a list with something unknown in it as none declared', () => {
    const good = { code: 'a', message: 'A.', level: 'risk' };
    expect(readTold({ risks: [good] }).risks).toEqual([good]);
    for (const bad of [null, 'x', { ...good, level: 'fine' }]) {
      expect(readTold({ risks: [good, bad] }).risks).toBeUndefined();
    }
  });
});

describe('an argument that is not shown', () => {
  it('is counted on a line of its own, from nowhere in particular', () => {
    const query = Object.fromEntries(
      Array.from({ length: 30 }, (_, i) => [`q${i}`, i]),
    );
    expect(shownParameters({ query }).at(-1)).toEqual({
      name: 'more',
      value: '7 more, not shown here',
    });
  });
});
