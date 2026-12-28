import {
  watchCopyGone,
  watchCopyMade,
  watchInstanceReady,
  watchInstancesGone,
} from './stacks.watch';

const ID = '9f68e8cd-1259-44eb-bcaa-74beeef24ba1';
const OTHER = '9f68e8cd-1259-44eb-bcaa-74beeef24ba2';
const db = (rows: object[]) => {
  const query = jest.fn(async (_sql: string, _values: unknown[]) => rows);
  return { query };
};
const question = (over: {
  params?: Record<string, string>;
  body?: unknown;
  result?: unknown;
}) => ({
  args: { params: over.params ?? {}, query: {}, body: over.body ?? null },
  result: over.result,
  since: new Date(),
  commandId: 'command-1',
});
const row = (state: string, over: object = {}) => ({
  id: ID,
  code: 'a1b2',
  state,
  left: 0,
  error: null,
  ...over,
});

describe('a temporary instance that was asked for', () => {
  const look = (state: string, over: object = {}, answer: object = {}) =>
    watchInstanceReady(
      db([row(state, over)]) as never,
      question({ result: { id: ID, ...answer } }),
    );

  it.each([
    ['requested', 'waiting'],
    ['preparing', 'waiting'],
    ['ready', 'succeeded'],
    ['failed', 'failed'],
    ['needs_check', 'failed'],
    ['removing', 'failed'],
    ['removed', 'failed'],
  ])('that is %s has %s', async (state, seen) => {
    expect((await look(state)).state).toBe(seen);
  });

  it('says why it stopped', async () => {
    expect(await look('failed', { error: 'No room for it.' })).toMatchObject({
      reason: 'failed',
      says: 'No room for it.',
    });
  });

  it('that sleeps was not woken, unless it slept already and was only changed', async () => {
    expect((await look('asleep', {}, { state: 'preparing' })).state).toBe(
      'failed',
    );
    expect((await look('asleep', {}, { state: 'asleep' })).state).toBe(
      'succeeded',
    );
  });

  it('is the one the route names, where it names one', async () => {
    const { query } = db([row('ready')]);
    await watchInstanceReady(
      { query } as never,
      question({ params: { instanceId: ID, stackId: OTHER } }),
    );
    expect(query.mock.calls[0][1]).toEqual([[ID]]);
  });

  it.each(['failed', 'needs_check', 'asleep', 'preparing'])(
    'that is %s and was only given a new end has it',
    async (state) => {
      const seen = (body: object) =>
        watchInstanceReady(
          db([row(state)]) as never,
          question({ params: { instanceId: ID }, body, result: { id: ID } }),
        );
      expect(await seen({ expiresAt: '2026-12-30T00:00:00Z' })).toMatchObject({
        state: 'succeeded',
        says: 'Its new end is saved.',
      });
      expect((await seen({ versions: [{}] })).state).not.toBe('succeeded');
    },
  );

  it('that nobody can name any more is not called done', async () => {
    expect(
      (await watchInstanceReady(db([]) as never, question({}))).state,
    ).toBe('uncertain');
  });
});

describe('temporary instances asked to go', () => {
  const gone = (rows: object[], ids = [ID, OTHER]) =>
    watchInstancesGone(
      db(rows) as never,
      question({ body: { removeInstances: ids } }),
    );

  it('are gone when nothing of any is left', async () => {
    expect((await gone([row('removed'), row('removed')])).state).toBe(
      'succeeded',
    );
    expect(await gone([row('removed'), row('removing')])).toMatchObject({
      state: 'waiting',
      says: '1 of 2 removed.',
    });
  });

  it('that do not go are a failure once nothing else is moving', async () => {
    const stuck = row('removal_blocked', { left: 2 });
    expect((await gone([stuck, row('removing')])).state).toBe('waiting');
    expect(await gone([stuck, row('removed')])).toMatchObject({
      state: 'failed',
      says: 'a1b2: 2 of its parts did not go.',
    });
  });

  it('are none when none was named, and nothing is read', async () => {
    const { query } = db([]);
    expect(
      (await watchInstancesGone({ query } as never, question({}))).state,
    ).toBe('succeeded');
    expect(query).not.toHaveBeenCalled();
  });
});

describe('a permanent copy', () => {
  const made = (copy: object[], result: object = { stackId: ID }) => {
    const { query } = db(copy);
    return {
      query,
      seen: watchCopyMade(
        { query } as never,
        question({ params: { stackId: OTHER }, result }),
      ),
    };
  };
  const copy = (state: string | null, gone = false) => [
    { state, gone, error: null },
  ];

  it.each([
    ['making', 'waiting'],
    [null, 'succeeded'],
    ['failed', 'failed'],
    ['needs_check', 'failed'],
    ['leaving', 'failed'],
  ])('that is %s has %s', async (state, seen) => {
    const { seen: said, query } = made(copy(state));
    expect((await said).state).toBe(seen);
    expect(query.mock.calls[0][1]).toEqual([ID]);
  });

  it('is never taken for its original', async () => {
    const { seen, query } = made(copy(null), {});
    expect((await seen).state).toBe('uncertain');
    expect(query).not.toHaveBeenCalled();
  });

  it('given up is over when its stack is gone', async () => {
    const look = async (rows: object[]) =>
      (
        await watchCopyGone(
          db(rows) as never,
          question({ params: { stackId: ID } }),
        )
      ).state;
    expect(await look(copy('leaving'))).toBe('waiting');
    expect(await look(copy('leaving', true))).toBe('succeeded');
    expect(await look([])).toBe('succeeded');
  });
});
