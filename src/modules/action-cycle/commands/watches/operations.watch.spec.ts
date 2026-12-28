import { watchOperations, watchStorageGrowth } from './operations.watch';

const OP = '9f68e8cd-1259-44eb-bcaa-74beeef24ba1';
const question = (result: unknown) => ({
  args: undefined,
  result,
  since: new Date(),
  commandId: 'command-1',
});
const row = (over: object = {}) => ({
  id: OP,
  status: 'COMPLETED',
  name: 'shop',
  error: null,
  growthProblem: null,
  ...over,
});
const db = (rows: object[]) => ({ query: jest.fn(async () => rows) }) as never;

describe('every operation a command started', () => {
  it('waits for the last one', async () => {
    expect(
      await watchOperations(
        db([row(), row({ id: 'b', status: 'PENDING' })]),
        question({ operationId: OP }),
      ),
    ).toMatchObject({ state: 'waiting', says: '1 of 2 parts done.' });
  });

  it('succeeds when all did', async () => {
    expect(
      await watchOperations(db([row(), row()]), question({ operationId: OP })),
    ).toMatchObject({ state: 'succeeded' });
  });

  it('names the one that failed', async () => {
    expect(
      await watchOperations(
        db([
          row(),
          row({ status: 'FAILED', name: 'shop-db', error: 'Still in use.' }),
        ]),
        question({ operationId: OP }),
      ),
    ).toMatchObject({ state: 'failed', says: 'shop-db: Still in use.' });
  });

  it('tells nothing left to do from work that left no trace', async () => {
    expect(
      await watchOperations(db([]), question({ done: true, operationId: '' })),
    ).toMatchObject({ state: 'succeeded', says: 'It was already done.' });
    expect(
      await watchOperations(db([]), question({ operationId: OP })),
    ).toMatchObject({ state: 'uncertain', reason: 'operation_missing' });
  });
});

describe('storage that grows', () => {
  it('is not done while the server cannot use the space', async () => {
    expect(
      await watchStorageGrowth(
        db([row({ growthProblem: 'resize2fs: job failed' })]),
        question({ operationId: OP }),
      ),
    ).toMatchObject({ state: 'failed', reason: 'not_usable_yet' });
  });

  it('is done otherwise, and waits as its operation does', async () => {
    const asked = question({ operationId: OP });
    expect(await watchStorageGrowth(db([row()]), asked)).toMatchObject({
      state: 'succeeded',
    });
    expect(
      await watchStorageGrowth(db([row({ status: 'IN_PROGRESS' })]), asked),
    ).toMatchObject({ state: 'waiting' });
  });
});
