import {
  HELD,
  riskOf,
  stopsOriginal,
} from '../../stacks/data/real/real-data.core';
import { dataClause } from '../../stacks/dto/real-data-clauses';
import {
  type CommandTarget,
  changedSince,
  operationKeyOf,
  shownParameters,
} from './command.core';
import { MOST_CHOICES } from './shown-choices.core';

const shown = (body: unknown) =>
  Object.fromEntries(shownParameters({ body }).map((p) => [p.name, p.value]));

describe('what a person reads of a call before answering', () => {
  it('names the image and the branch, and hides the rest of the source', () => {
    expect(
      shown({
        sourceConfig: {
          type: 'docker_image',
          imageRef: 'ghcr.io/acme/shop:1.4',
          valuesYaml: 'adminPassword: hunter2',
        },
      }),
    ).toEqual({
      'sourceConfig.imageRef': 'ghcr.io/acme/shop:1.4',
      sourceConfig: 'type, imageRef, valuesYaml (values hidden)',
    });
  });

  it.each([
    ['startCommand', 'run --token hunter2'],
    ['command', ['run', '--token', 'hunter2']],
    ['args', ['--password=hunter2']],
    ['labels', { note: 'hunter2' }],
    ['metadata', { note: 'hunter2' }],
    ['adminPassword', 'hunter2'],
  ])('never shows what %s holds', (field, value) => {
    expect(JSON.stringify(shown({ [field]: value }))).not.toContain('hunter2');
  });

  it('shows where an address points and nothing that could open it', () => {
    expect(
      shown({
        repo: 'https://ann:hunter2@git.example.com/acme/shop?key=hunter2',
        db: 'postgres://ann:hunter2@db.example.com:5432/shop',
        site: 'https://example.com',
        odd: 'see http://[hunter2',
      }),
    ).toEqual({
      repo: 'https://git.example.com/…',
      db: 'postgres://db.example.com:5432/…',
      site: 'https://example.com',
      odd: 'an address, not shown',
    });
  });
});

describe('what a person reads of the data a copy takes', () => {
  const ID = '0b0c0d0e-0000-4000-8000-000000000001';
  const db = { component: 'db', use: 'copy' };

  it('is each component, with its choice, its backup and the day of it', () => {
    expect(
      shown({
        databases: [
          db,
          { component: 'cache', use: 'empty' },
          {
            component: 'old',
            use: 'copy',
            from: 'backup',
            artifactId: ID,
            takenAt: '2026-12-20T10:00:00.000Z',
          },
          {
            component: 'later',
            use: 'copy',
            from: 'backup',
            artifactId: ID,
            takenAt: '2026-12-20T10:00:00.000Z',
            at: '2026-12-21T10:00:00Z',
          },
          { ...db, component: 'new', from: 'backup', fresh: true },
          {
            ...db,
            component: 'lost',
            from: 'backup',
            artifactId: ID,
            takenAt: null,
          },
          { ...db, component: 'vault', confirm: 'secrets' },
        ],
        dataKeys: [
          { component: 'api', name: 'FIELD_ENCRYPTION_KEY', use: 'original' },
          { component: 'api', name: 'OTHER_KEY', use: 'new' },
        ],
      }),
    ).toEqual({
      'databases.db': 'copied as it is now',
      'databases.cache': 'starts empty',
      'databases.old':
        'copied from its backup of 2026-12-20 10:00 UTC (0b0c0d0e)',
      'databases.later':
        'copied from its backup of 2026-12-20 10:00 UTC (0b0c0d0e), as it was at 2026-12-21 10:00 UTC',
      'databases.new': 'copied from a new backup of it',
      'databases.lost': `copied from backup ${ID}, which Flui does not know`,
      'databases.vault':
        'copied as it is now, every secret in it included, which whoever may use the copy can read',
      'dataKeys.api.FIELD_ENCRYPTION_KEY':
        'the key of the original is given to the copy',
      'dataKeys.api.OTHER_KEY':
        'a new key: what the original one encrypted can no longer be read',
    });
  });

  it.each([
    ['2026-12-21T11:00:30+01:00', '2026-12-21 10:00:30 UTC'],
    ['last Friday, more or less', 'last Friday, more or less'],
  ])('writes the moment %s as %s', (at, said) => {
    const databases = [
      { ...db, from: 'backup', artifactId: ID, takenAt: at, at },
    ];
    expect(shown({ databases })['databases.db']).toBe(
      `copied from its backup of ${said} (0b0c0d0e), as it was at ${said}`,
    );
  });

  it('says of files Flui does not recognise that it does not know them', () => {
    const databases = [{ ...db, isUnknown: true }];
    expect(shown({ databases })['databases.db']).toBe(
      'copied as it is now, its files included, which Flui does not recognise, so it does not know what is in them',
    );
  });

  it.each(HELD)('says of %s the risk the question itself says', (confirm) => {
    const databases = [{ ...db, confirm }];
    for (const stopOriginal of [undefined, 10]) {
      const body = { databases, stopOriginal };
      const risk = riskOf(confirm, stopsOriginal(body));
      const line = shown(body)['databases.db'];
      const question = dataClause(body);
      expect(line.endsWith(risk ?? 'its files included')).toBe(true);
      if (risk) expect(question).toContain(risk);
      expect(line.includes('not of one moment')).toBe(
        question.includes('not of one moment'),
      );
    }
  });

  it('is all of them after as many other arguments as there may be', () => {
    const others = Object.fromEntries(
      Array.from({ length: 30 }, (_, i) => [`field${i}`, i]),
    );
    const databases = Array.from({ length: MOST_CHOICES }, (_, i) => ({
      ...db,
      component: `db${i}`,
    }));
    const said = shownParameters({ body: { ...others, databases } });
    expect(
      said.filter(({ name }) => name.startsWith('databases.')),
    ).toHaveLength(MOST_CHOICES);
    expect(said).toContainEqual({
      name: 'more',
      value: '7 more, not shown here',
    });
  });

  it('says how many it leaves out, and how much of a long one', () => {
    const databases = Array.from({ length: MOST_CHOICES + 3 }, () => db);
    expect(shownParameters({ body: { databases } }).at(-1)).toEqual({
      name: 'databases',
      value: '3 more, not shown here',
      in: 'body',
      choice: true,
    });
    expect(shown({ note: 'x'.repeat(170) }).note).toMatch(
      /x… \(10 more characters\)$/,
    );
  });

  it('keeps to itself what an item brings along that may be a secret', () => {
    const said = shown({
      databases: [
        { ...db, password: 'hunter2', env: { A: 'hunter2' }, note: 'hello' },
        { use: 'copy', component: { token: 'hunter2' } },
        'hunter2',
      ],
    });
    expect(JSON.stringify(said)).not.toContain('hunter2');
    expect(said['databases.db']).toBe(
      'copied as it is now; password: hidden; env: A (values hidden); note: hello',
    );
    expect(said['databases.item 3']).toBe('no choice Flui knows');
  });

  it('names no other list one by one', () => {
    expect(shown({ versions: [db, db], constructor: [db] })).toEqual({
      versions: '2 items',
      constructor: '1 item',
    });
  });

  it('never shows the values a stack file is given', () => {
    const said = shown({ values: { api: { MAIL_DSN: 'hunter2' } } });
    expect(said).toEqual({ values: 'api (values hidden)' });
  });
});

describe('a resource whose yes covers more than itself', () => {
  const target = (taken?: string[]): CommandTarget => ({
    type: 'application',
    id: 'a',
    ...(taken ? { taken } : {}),
  });

  it.each([
    [['a'], ['a', 'b']],
    [['a', 'b'], ['a']],
    [['a'], ['b']],
    [undefined, ['a']],
    [['a'], undefined],
  ])('has changed from %j to %j', (asked, now) => {
    expect(changedSince(target(asked), target(now))).toContain('goes with it');
  });

  it('has not when the same goes with it', () => {
    expect(changedSince(target(['a']), target(['a']))).toBeUndefined();
    expect(changedSince(target(), target([]))).toBeUndefined();
  });
});

it('keeps a long operation key whole, so that it is refused and not ignored', () => {
  expect(operationKeyOf({ 'idempotency-key': 'k'.repeat(300) })).toHaveLength(
    300,
  );
  expect(operationKeyOf({ 'idempotency-key': '  ' })).toBeUndefined();
});
