jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('chalk', () => {
  const same = (text: string) => text;
  const chalk: any = new Proxy(same, { get: () => chalk });
  return { __esModule: true, default: chalk };
});
jest.mock('ora', () => ({
  __esModule: true,
  default: () => {
    const spinner: any = { stop: jest.fn(), fail: jest.fn() };
    spinner.start = () => spinner;
    return spinner;
  },
}));
jest.mock('../../lib/prompts', () => ({ confirmPrompt: jest.fn() }));
jest.mock('../../lib/resolve-cluster', () => ({
  resolveClusterRef: async () => ({ id: 'c1' }),
}));

import { confirmPrompt } from '../../lib/prompts';
import { CliAppService } from '../../lib/services/cli-app.service';
import AppBuildReporting from './build-reporting';

const APP = { id: 'a1', name: 'shop-api' };

function setup(needsRepair: boolean) {
  const repairBuildReporting = jest
    .fn()
    .mockResolvedValue({ repaired: [APP], skipped: [] });
  jest.spyOn(CliAppService, 'create').mockResolvedValue({
    getAppByName: async () => APP,
    getBuildReporting: async () => ({
      repository: 'acme/shop',
      needsRepair,
      applications: needsRepair ? [APP] : [],
      hiddenApplications: 0,
    }),
    repairBuildReporting,
  } as never);
  const printed: string[] = [];
  jest.spyOn(console, 'log').mockImplementation((line) => {
    printed.push(String(line));
  });
  const run = (...argv: string[]) => {
    const command = new AppBuildReporting(['shop-api', ...argv], {
      runHook: async () => ({ successes: [], failures: [] }),
    } as never);
    return command.run();
  };
  return { run, repairBuildReporting, output: () => printed.join('\n') };
}

afterEach(() => jest.restoreAllMocks());

describe('flui app build-reporting', () => {
  it('only reports unless it is asked to repair', async () => {
    const t = setup(true);
    await t.run();
    expect(t.repairBuildReporting).not.toHaveBeenCalled();
    expect(t.output()).toContain('--repair');
  });

  it('shows what it touches and stops when the person says no', async () => {
    const t = setup(true);
    (confirmPrompt as jest.Mock).mockResolvedValue(false);
    await t.run('--repair');
    expect(t.output()).toContain('• shop-api');
    expect(t.output()).toContain('Nothing was changed');
    expect(t.repairBuildReporting).not.toHaveBeenCalled();
  });

  it('repairs once the person agrees', async () => {
    const t = setup(true);
    (confirmPrompt as jest.Mock).mockResolvedValue(true);
    await t.run('--repair');
    expect(t.repairBuildReporting).toHaveBeenCalledWith('a1', undefined);
    expect(t.output()).toContain('✓ shop-api');
  });

  it('says before asking that another installation on the same repository is affected', async () => {
    const t = setup(true);
    let shown = '';
    (confirmPrompt as jest.Mock).mockImplementation(async () => {
      shown = t.output();
      return false;
    });
    await t.run('--repair');
    expect(shown).toContain('another Flui installation');
  });

  it('repairs with --force though nothing looks wrong, and still asks', async () => {
    const t = setup(false);
    (confirmPrompt as jest.Mock).mockResolvedValue(true);
    await t.run('--repair', '--force');
    expect(confirmPrompt).toHaveBeenCalled();
    expect(t.repairBuildReporting).toHaveBeenCalledWith('a1', true);
  });

  it('changes nothing when there is nothing to repair', async () => {
    const t = setup(false);
    await t.run('--repair', '--yes');
    expect(t.repairBuildReporting).not.toHaveBeenCalled();
  });

  it('prints only JSON with --json, and will not repair without --yes', async () => {
    const t = setup(true);
    await expect(t.run('--repair', '--json')).rejects.toThrow('--yes');
    await t.run('--repair', '--json', '--yes');
    expect(JSON.parse(t.output())).toEqual({ repaired: [APP], skipped: [] });
  });
});
