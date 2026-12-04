jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('chalk', () => {
  const same = (text: string) => text;
  const chalk: any = new Proxy(same, { get: () => chalk });
  return { __esModule: true, default: chalk };
});
jest.mock('ora', () => ({ __esModule: true, default: () => ({}) }));
jest.mock('../../lib/nest-app', () => ({}));
jest.mock('../../lib/control-plane-api', () => ({}));
jest.mock('../../lib/context-banner', () => ({}));

import { planFlags } from './refresh-manifests';

describe('the apply command a dry run prints', () => {
  it('repeats every file the dry run was limited to', () => {
    expect(
      planFlags({
        only: ['04c-vmalert.yaml', '04a-kube-state-metrics.yaml'],
        'overwrite-modified': true,
      }),
    ).toBe(
      ' --only 04c-vmalert.yaml --only 04a-kube-state-metrics.yaml --overwrite-modified',
    );
  });

  it('adds nothing for a dry run of every file with no permission given', () => {
    expect(planFlags({})).toBe('');
  });
});
