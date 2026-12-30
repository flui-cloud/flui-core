jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('chalk', () => {
  const same = (text: string) => text;
  const chalk: any = new Proxy(same, { get: () => chalk });
  return { __esModule: true, default: chalk };
});
jest.mock('ora', () => {
  const spinner = { start: () => spinner, succeed: () => {}, fail: () => {} };
  return { __esModule: true, default: () => spinner };
});
jest.mock('inquirer', () => ({ __esModule: true, default: {} }));
jest.mock('../lib/resolve-cluster', () => ({
  resolveClusterRef: async () => ({ id: 'c1', name: 'prod' }),
}));

import { ApiError } from '../lib/api-client';
import Deploy from './deploy';

const HINT = 'deploy again with --allow-master';

async function run(flags: Record<string, unknown>, refusal?: ApiError) {
  const post = jest.fn(async (_path: string, _body: object) => {
    if (refusal) throw refusal;
    return { slug: 'shop-1', name: 'shop' };
  });
  const printed: string[] = [];
  const log = jest
    .spyOn(console, 'log')
    .mockImplementation((text = '') => void printed.push(text));
  const command = Object.assign(Object.create(Deploy.prototype), {
    exit: (code: number) => {
      throw new Error(`exit ${code}`);
    },
    recordLink: async () => undefined,
  });
  await command
    .runSourceDeploy(
      { post },
      'kind: Application',
      {
        repo: 'acme/shop',
        branch: 'main',
        'no-build': true,
        detach: true,
        ...flags,
      },
      '/repo/flui.yaml',
    )
    .catch(() => undefined);
  log.mockRestore();
  return { sent: post.mock.calls[0][1], printed: printed.join('\n') };
}

describe('flui deploy --allow-master, for an application', () => {
  it('is sent when given, and only then', async () => {
    const given = await run({ 'allow-master': true });
    expect(given.sent).toMatchObject({ allowMasterPlacement: true });
    const left = await run({ 'allow-master': false });
    expect(left.sent).not.toHaveProperty('allowMasterPlacement');
  });

  it('is named when the server refuses for want of it', async () => {
    const message = 'Service "db" keeps its data on one server.';
    const { printed } = await run(
      {},
      new ApiError(message, 400, { code: 'NO_WORKER_FOR_DEDICATED_APP' }),
    );
    expect(printed).toContain(message);
    expect(printed).toContain(HINT);
  });

  it('is not named for any other refusal', async () => {
    const { printed } = await run({}, new ApiError('No room.', 400, {}));
    expect(printed).toContain('No room.');
    expect(printed).not.toContain(HINT);
  });
});
