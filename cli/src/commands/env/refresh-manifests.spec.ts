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

import EnvRefreshManifests, { planFlags } from './refresh-manifests';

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

describe('what a plan shows of a file the release retired', () => {
  const shown = (applied: boolean) => {
    const lines: string[] = [];
    const command = Object.create(EnvRefreshManifests.prototype);
    command.log = (line = '') => lines.push(line);
    command.render(
      {
        ref: 'r',
        planId: 'p1',
        indexed: true,
        entries: [
          { name: '08-old.yaml', action: 'remove' },
          { name: '09-same.yaml', action: 'unchanged' },
        ],
        ...(applied
          ? { wrote: [], removed: ['08-old.yaml'], backupPath: '/b/p1' }
          : {}),
      },
      applied,
    );
    return lines.join('\n');
  };

  it('lists it as a change to apply', () => {
    expect(shown(false)).toMatch(/remove\s+08-old\.yaml/);
    expect(shown(false)).toContain('--apply --plan p1');
  });

  it('says it is gone and where its copy is', () => {
    expect(shown(true)).toMatch(/removed\s+08-old\.yaml/);
    expect(shown(true)).toContain('/b/p1');
  });
});
