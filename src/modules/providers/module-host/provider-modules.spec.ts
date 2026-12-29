import { Resource } from './contract.generated';
import {
  MemoryOperationStore,
  OperationRecord,
  OtherAccountError,
} from './operation-runner';
import { ModuleGateway, labelSafe } from './provider-modules';

const KEY = 'server/cluster-1/node-1';
const server = {
  type: 'server',
  role: 'main',
  id: '1',
  key: labelSafe('acme', KEY),
} as Resource;

/** A provider that is only known by its credential, or that says who it is. */
function world({ fromCredential }: { fromCredential: boolean }) {
  const journal = new MemoryOperationStore();
  const state = { token: 'first', visible: [server] as Resource[] };
  const steps: unknown[] = [];
  const step = jest.fn();
  const gateway = () =>
    new ModuleGateway(
      {
        id: 'acme',
        methods: [],
        connection: {
          fields: [{ key: 'token', secret: true, savedAs: 'apiKey' }],
        },
      } as never,
      {
        call: async (method: string) =>
          method === 'connection.check'
            ? { account: { fingerprint: state.token, fromCredential } }
            : { resources: state.visible },
        step: async (_: string, __: unknown, ___: unknown, at: unknown) => {
          steps.push(at);
          return step();
        },
      } as never,
      { journal, installation: async () => 'home' },
      {
        credentials: { getActiveApiToken: async () => state.token } as never,
      },
    );
  const create = () => gateway().run('servers.create', KEY, {} as never);
  const interrupted = async (resources: Resource[]) => {
    step
      .mockReturnValueOnce({ state: 'running', resources })
      .mockReturnValueOnce({ state: 'odd' });
    await expect(create()).rejects.toThrow();
    step.mockReturnValue({ state: 'done', resources: [server], value: {} });
    state.token = 'second';
  };
  return { state, steps, create, interrupted, journal, gateway };
}

describe('the key of an operation', () => {
  it('fits in the label of any provider, and is always the same', () => {
    const long = `server/${'c'.repeat(36)}/${'n'.repeat(63)}`;
    const safe = (key: string) => labelSafe('acme', key);
    expect(safe(long)).toMatch(/^server-[0-9a-f]{40}$/);
    expect(safe(long)).toBe(safe(long));
    expect(safe(long)).not.toBe(safe(`${long}x`));
    expect(safe(safe(long))).toBe(safe(long));
  });

  it('is another one at another provider', () => {
    const network = 'network/paris/flui-net';
    expect(labelSafe('acme', network)).not.toBe(labelSafe('other', network));
  });

  it('is what the module receives', async () => {
    const { steps, create, interrupted } = world({ fromCredential: true });
    await interrupted([]);
    await create();
    expect(steps).toEqual(
      steps.map(() => expect.objectContaining({ key: labelSafe('acme', KEY) })),
    );
  });
});

describe('something left half way', () => {
  it.each([
    ['running', [], true],
    ['failed', [server], true],
    ['failed', [], false],
    ['done', [server], false],
  ])('%s with %j', async (state, resources, unfinished) => {
    const { journal, gateway } = world({ fromCredential: true });
    await journal.create({ state, resources } as unknown as OperationRecord);
    expect(await gateway().unfinished(KEY, 'servers.create')).toBe(unfinished);
  });
});

describe('a credential replaced while something is being made', () => {
  it('goes on when what was made is found with the new one', async () => {
    const { steps, create, interrupted } = world({ fromCredential: true });
    await interrupted([server]);
    await create();
    expect(steps.at(-1)).toMatchObject({ step: 2, resources: [server] });
  });

  it('goes on when nothing had been made', async () => {
    const { create, interrupted } = world({ fromCredential: true });
    await interrupted([]);
    await expect(create()).resolves.toMatchObject({ resources: [server] });
  });

  it('stops when what was made is not there: it is another account', async () => {
    const { state, create, interrupted } = world({ fromCredential: true });
    await interrupted([server]);
    state.visible = [{ ...server, id: '2' }];
    await expect(create()).rejects.toThrow(OtherAccountError);
  });

  it('stops when the provider itself says it is another account', async () => {
    const { create, interrupted } = world({ fromCredential: false });
    await interrupted([server]);
    await expect(create()).rejects.toThrow(OtherAccountError);
  });
});
