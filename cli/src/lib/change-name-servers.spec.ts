import type { NameServersView } from 'src/modules/name-servers/name-servers-view.core';
import {
  changeNameServers,
  withOneMore,
  withoutOne,
} from './change-name-servers';
import { chosenWith } from './name-servers-flag';
import { nameServerLines } from './name-servers-render';

jest.mock('chalk', () => {
  const same = (text: string) => text;
  return {
    __esModule: true,
    default: { green: same, yellow: same, red: same, dim: same, bold: same },
  };
});

const mockFollow = jest.fn();
const mockConfirm = jest.fn();
jest.mock('./follow-operation', () => ({
  followOperation: (...all: unknown[]) => mockFollow(...all),
}));
jest.mock('@inquirer/prompts', () => ({
  confirm: (...all: unknown[]) => mockConfirm(...all),
}));
jest.mock('ora', () => ({
  __esModule: true,
  default: () => ({
    start: () => ({ text: '', succeed: jest.fn(), fail: jest.fn() }),
  }),
}));

const view = (servers: string[] | null): NameServersView => ({
  choice: servers ? { source: 'addresses', servers } : { source: 'provider' },
  says: servers?.join(', ') ?? "the provider's own",
  ready: null,
  nameServers: (servers ?? []).map((address) => ({ address, name: null })),
  warning: null,
  canChange: true,
  whyNot: null,
  servers: [
    {
      server: 'production-1',
      reported: true,
      follows: false,
      source: 'addresses',
      nameServers: [
        { address: '1.1.1.1', name: 'Cloudflare', answers: true },
        { address: '10.0.0.2', name: null, answers: false },
      ],
      alsoOverIpv6: [],
    },
  ],
  change: null,
});

const wrong = (got: { choice: unknown } | { wrong: string }) =>
  'wrong' in got ? got.wrong : got.choice;

describe('one name server more, or one less', () => {
  it('keeps the others, in their order', () => {
    expect(wrong(withOneMore(view(['1.1.1.1']), '9.9.9.9'))).toEqual({
      source: 'addresses',
      servers: ['1.1.1.1', '9.9.9.9'],
    });
    expect(wrong(withoutOne(view(['1.1.1.1', '8.8.8.8']), '8.8.8.8'))).toEqual({
      source: 'addresses',
      servers: ['1.1.1.1'],
    });
  });

  it('never leaves a cluster without one', () => {
    expect(wrong(withoutOne(view(['1.1.1.1']), '1.1.1.1'))).toMatch(
      /only one. Add another/,
    );
  });

  it('refuses a fourth, one already there, one not there and a wrong address', () => {
    const three = view(['1.1.1.1', '9.9.9.10', '8.8.8.8']);
    expect(wrong(withOneMore(three, '9.9.9.9'))).toMatch(/At most 3/);
    expect(wrong(withOneMore(view(['1.1.1.1']), '1.1.1.1'))).toMatch(/twice/);
    expect(wrong(withoutOne(three, '9.9.9.9'))).toMatch(/is not one of them/);
    expect(wrong(withOneMore(view(['1.1.1.1']), 'dns.example'))).toEqual(
      expect.any(String),
    );
  });

  it("says how to leave the provider's own", () => {
    expect(wrong(withOneMore(view(null), '1.1.1.1'))).toMatch(/resolvers set/);
    expect(wrong(withoutOne(view(null), '1.1.1.1'))).toMatch(/resolvers set/);
  });
});

describe('choosing them when Flui or a cluster is installed', () => {
  it.each([
    [undefined, ['9.9.9.10', '1.1.1.1']],
    ['cloudflare-google', ['1.1.1.1', '8.8.8.8']],
    ['10.0.0.2, 10.0.0.3', ['10.0.0.2', '10.0.0.3']],
  ])('reads %s', (text, servers) =>
    expect(chosenWith(text)).toEqual({
      choice: { source: 'addresses', servers },
    }),
  );

  it("takes the provider's own, except where applications cannot reach them", () => {
    expect(chosenWith('provider', 'hetzner')).toEqual({
      choice: { source: 'provider' },
    });
    expect(chosenWith('provider', 'google')).toHaveProperty('wrong');
  });
});

describe('a change from the command line', () => {
  const cluster = { id: 'c', name: 'production' };
  const client = () => ({
    api: {},
    change: jest.fn().mockResolvedValue({ change: { operationId: 'op' } }),
  });

  beforeEach(() => jest.clearAllMocks());

  it('changes nothing when the person says no', async () => {
    mockConfirm.mockResolvedValue(false);
    const api = client();
    const done = await changeNameServers(
      api as never,
      cluster,
      view(['1.1.1.1']),
      { source: 'provider' },
      { yes: false, log: jest.fn() },
    );
    expect(done).toBe(false);
    expect(api.change).not.toHaveBeenCalled();
  });

  it.each([
    ['COMPLETED', true],
    ['FAILED', false],
  ])('warns, follows the work and ends with %s', async (status, good) => {
    mockFollow.mockResolvedValue({ status, metadata: {} });
    const lines: string[] = [];
    const api = client();
    const done = await changeNameServers(
      api as never,
      cluster,
      view(['1.1.1.1']),
      { source: 'addresses', servers: ['10.0.0.2'] },
      { yes: true, log: (line) => lines.push(line) },
    );
    expect(done).toBe(good);
    expect(mockConfirm).not.toHaveBeenCalled();
    expect(lines.join('\n')).toMatch(/up to about an hour/);
  });
});

it('shows what each server asks and which one does not answer', () => {
  const text = nameServerLines(
    view(['1.1.1.1', '9.9.9.10']),
    'production',
  ).join('\n');
  expect(text).toContain('Name servers of production:');
  expect(text).toContain('10.0.0.2 does not answer');
  expect(text).toContain('uses others than the cluster is set to');
});
