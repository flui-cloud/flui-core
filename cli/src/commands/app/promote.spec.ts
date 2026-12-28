jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('chalk', () => {
  const same = (text: string) => text;
  const chalk: any = new Proxy(same, { get: () => chalk });
  return { __esModule: true, default: chalk };
});
jest.mock('ora', () => ({ __esModule: true, default: () => ({}) }));
jest.mock('inquirer', () => ({ __esModule: true, default: {} }));
jest.mock('../../lib/resolve-cluster', () => ({
  resolveClusterRef: async (ref?: string) => ({ id: ref ?? 'c1' }),
}));
jest.mock('../../lib/prompts', () => ({ confirmPrompt: jest.fn() }));
jest.mock('../../lib/services/cli-app.service', () => ({
  CliAppService: { create: jest.fn() },
}));

import { confirmPrompt } from '../../lib/prompts';
import { CliAppService } from '../../lib/services/cli-app.service';
import AppPromote from './promote';

const UNKNOWN = {
  code: 'BUILD_VALUES_UNKNOWN',
  message: 'Flui does not know.',
};
const ACCEPT = 'accept-unknown-build-values';

async function run(
  flags: Record<string, unknown>,
  preview: Record<string, unknown> = {},
  answer = false,
) {
  jest.mocked(confirmPrompt).mockReset().mockResolvedValue(answer);
  const promote = jest.fn(async () => ({ id: 'op1' }));
  jest.mocked(CliAppService.create).mockResolvedValue({
    getAppByName: async (name: string) => ({ id: name, name }),
    getPromotionPreview: async () => ({
      possible: true,
      from: {
        id: 'staging',
        name: 'staging',
        version: { revisionNumber: 7, digest: 'sha256:a', commitSha: null },
      },
      to: { id: 'shop', name: 'shop', version: null },
      refusals: [],
      confirmation: null,
      warnings: [],
      keeps: [],
      differences: {
        variablesOnlyOnSource: [],
        variablesOnlyHere: [],
        settings: [],
      },
      ...preview,
    }),
    promote,
  } as never);
  const printed: string[] = [];
  const command = Object.assign(Object.create(AppPromote.prototype), {
    log: (text = '') => void printed.push(text),
  });
  const failure = await command
    .promote({ from: 'staging', to: 'shop' }, flags)
    .then(
      () => null,
      (err: Error) => err,
    );
  return { promote, failure, printed: printed.join('\n') };
}

describe('flui app promote', () => {
  it('releases the version it showed once the person says yes', async () => {
    const { promote, failure } = await run({}, {}, true);
    expect(failure).toBeNull();
    expect(promote).toHaveBeenCalledWith('shop', 'staging', {
      revisionNumber: 7,
      digest: 'sha256:a',
    });
  });

  it.each([
    ['a no', {}],
    ['a no to --json', { json: true }],
    ['--dry-run, even with --yes', { 'dry-run': true, yes: true }],
  ])('changes nothing after %s', async (_when, flags) => {
    const { promote, failure } = await run(flags);
    expect(failure).toBeNull();
    expect(promote).not.toHaveBeenCalled();
  });

  it('exits with an error and the reason when it cannot be promoted', async () => {
    const { promote, failure, printed } = await run(
      { yes: true },
      {
        possible: false,
        refusals: [{ code: 'IMAGE_GONE', message: 'The image is gone.' }],
      },
    );
    expect(failure).not.toBeNull();
    expect(printed).toContain('The image is gone.');
    expect(promote).not.toHaveBeenCalled();
  });

  it('does not take --yes as an answer about what Flui does not know', async () => {
    const { promote, failure } = await run(
      { yes: true },
      { confirmation: UNKNOWN },
    );
    expect(failure?.message).toContain(`--${ACCEPT}`);
    expect(promote).not.toHaveBeenCalled();
  });

  it('says that it was accepted when the person accepts it by name', async () => {
    const { promote } = await run(
      { yes: true, [ACCEPT]: true },
      { confirmation: UNKNOWN },
    );
    expect(promote).toHaveBeenCalledWith(
      'shop',
      'staging',
      expect.objectContaining({ acceptUnknownBuildValues: true }),
    );
  });
});
