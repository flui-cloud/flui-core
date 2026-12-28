import { REQUEST_TOOLS } from './request.tools';
import {
  operationKeyShape,
  takesOperationKey,
  withoutOperationKey,
} from './operation-key';
import { ALL_TOOLS } from './tool-registry';
import { toolInputSchema } from './mcp-tool.util';

const get = REQUEST_TOOLS.find((t) => t.name === 'request_get')!;
const list = REQUEST_TOOLS.find((t) => t.name === 'request_list')!;
const ID = '5b0f3f8e-6f3c-4e0e-9f61-0d9d2a4f0c11';

const request = (over: object = {}) => ({
  id: ID,
  sentence: 'restart application shop',
  status: 'APPROVED',
  open: false,
  ownerUserId: 'owner',
  parameters: [{ name: 'env', value: 'hidden' }],
  command: { id: 'c1', status: 'OBSERVING', finished: false },
  ...over,
});
const ctx = (...answers: object[]) => {
  const api = {
    get: jest.fn(() =>
      Promise.resolve(answers.length > 1 ? answers.shift() : answers[0]),
    ),
  };
  return { api } as never as { api: typeof api };
};

describe('reading what became of a request', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('answers at once unless told to wait', async () => {
    const c = ctx(request());
    await expect(
      get.run({ requestId: ID } as never, c as never),
    ).resolves.toMatchObject({ command: { status: 'OBSERVING' } });
    expect(c.api.get).toHaveBeenCalledTimes(1);
  });

  it('waits for the outcome, and stops as soon as there is one', async () => {
    const c = ctx(
      request({ status: 'PENDING', open: true, command: undefined }),
      request(),
      request({ command: { id: 'c1', status: 'SUCCEEDED', finished: true } }),
    );
    const answer = get.run(
      { requestId: ID, waitSeconds: 30 } as never,
      c as never,
    );
    await jest.advanceTimersByTimeAsync(6_000);
    await expect(answer).resolves.toMatchObject({
      command: { status: 'SUCCEEDED' },
    });
    expect(c.api.get).toHaveBeenCalledTimes(3);
  });

  it('does not wait on an outcome nobody can tell', async () => {
    const c = ctx(
      request({ command: { id: 'c1', status: 'UNCERTAIN', finished: false } }),
    );
    await get.run({ requestId: ID, waitSeconds: 50 } as never, c as never);
    expect(c.api.get).toHaveBeenCalledTimes(1);
  });

  it('hands the model the outcome, not the person’s side of the request', async () => {
    const [seen] = (await list.run({} as never, ctx([request()]) as never)) as [
      object,
    ];
    expect(seen).not.toHaveProperty('parameters');
    expect(seen).not.toHaveProperty('ownerUserId');
  });
});

describe('a name for one operation', () => {
  const restart = ALL_TOOLS.find((t) => t.name === 'app_restart')!;

  it('is offered only where one approved route stands behind the tool', () => {
    const approved = new Set(restart.routes);
    expect(takesOperationKey(restart, approved)).toBe(true);
    expect(takesOperationKey(restart, new Set())).toBe(false);
    expect(
      takesOperationKey(
        { routes: [...restart.routes!, 'POST /b'] },
        new Set([...approved, 'POST /b']),
      ),
    ).toBe(false);
  });

  it('is accepted by the schema and never reaches the tool', () => {
    const schema = toolInputSchema({
      ...restart.inputSchema,
      ...operationKeyShape,
    });
    const args = schema.parse({ id: 'a1', operationKey: ' nightly ' });
    expect(args).toMatchObject({ operationKey: 'nightly' });
    expect(withoutOperationKey(args)).toEqual({ id: 'a1' });
    expect(schema.safeParse({ id: 'a1', operationKey: '' }).success).toBe(
      false,
    );
  });
});
