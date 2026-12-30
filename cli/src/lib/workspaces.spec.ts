jest.mock('chalk', () => {
  const plain = (s: string) => s;
  return {
    __esModule: true,
    default: {
      green: plain,
      cyan: plain,
      red: plain,
      yellow: plain,
      dim: plain,
    },
  };
});
jest.mock('@oclif/core', () => ({
  Args: { string: () => ({}) },
  Flags: { string: () => ({}), integer: () => ({}), boolean: () => ({}) },
  Errors: { CLIError: class extends Error {} },
}));
jest.mock('./agent-requests', () => ({ agentRequestsApi: jest.fn() }));
jest.mock('./project-client', () => ({ ProjectClient: {} }));

import {
  WorkspaceView,
  backupsTable,
  nextOf,
  pick,
  runsTable,
  settingsOf,
  sizeOf,
  stateOf,
} from './workspaces';

const shop: WorkspaceView = {
  id: 'w1',
  name: 'Shop',
  status: 'running',
  cluster: { id: 'c', name: 'main' },
  projects: [],
  size: 'small',
  filesGb: 10,
  idleMinutes: 30,
  keepOn: false,
  running: [],
  terminals: [],
  jobsPaused: false,
  blocked: false,
};

describe('Workspaces in the terminal', () => {
  it('say whether one is on and why it is not', () => {
    expect(stateOf(shop)).toBe('on');
    expect(stateOf({ ...shop, status: 'stopped', reason: 'idle' })).toBe(
      'off (nobody was using it)',
    );
    expect(stateOf({ ...shop, status: 'failed', reason: 'no_room' })).toBe(
      'failed (not enough free memory)',
    );
  });

  it('say what the clock does next', () => {
    expect(nextOf({ ...shop, offAt: '2027-01-10T12:30:00Z' })).toBe(
      'off at 2027-01-10 12:30',
    );
    expect(
      nextOf({ ...shop, status: 'stopped', nextOnAt: '2027-01-11T07:58:00Z' }),
    ).toBe('on at 2027-01-11 07:58');
    expect(nextOf({ ...shop, keepOn: true })).toBe('stays on');
    expect(nextOf(shop)).toBe('-');
  });

  it('never call a run that was cut off a success', () => {
    const table = runsTable([
      {
        id: 'r',
        jobName: 'Tests',
        status: 'uncertain',
        reason: 'interrupted',
        dueAt: '2027-01-10T08:00:00Z',
        skipped: 2,
      },
    ]);
    expect(table).toContain('uncertain (it was cut off half way');
    expect(table).toContain('2 before it skipped');
  });

  it('say which backups are of a Workspace that is gone, and where one came back', () => {
    const backup = {
      id: 'b',
      workspaceName: 'Shop',
      destination: 'Main',
      status: 'done',
      trigger: 'daily',
      sizeBytes: 3 * 1024 * 1024,
      createdAt: '2027-01-10T08:00:00Z',
    };
    expect(backupsTable([backup])).toContain('Shop (deleted)');
    expect(
      backupsTable([
        {
          ...backup,
          workspaceId: 'w1',
          broughtBack: 'done',
          broughtBackTo: '/work/from-backup-1',
        },
      ]),
    ).toContain(
      '3.0 MB  Main         done, brought back to /work/from-backup-1',
    );
    expect([sizeOf(null), sizeOf(12), sizeOf(1536)]).toEqual([
      '-',
      '12 B',
      '1.5 KB',
    ]);
  });

  it('send only what was passed', async () => {
    const project = (name: string) => Promise.resolve(`id-${name}`);
    expect(await settingsOf({}, project)).toEqual({});
    expect(
      await settingsOf(
        { project: ['shop'], 'off-after': 60, 'keep-on': false },
        project,
      ),
    ).toEqual({ projectIds: ['id-shop'], idleMinutes: 60, keepOn: false });
  });

  it('find one by name, and ask for the ID when two share it', () => {
    const rows = [shop, { ...shop, id: 'w2', name: 'Bench' }];
    const find = (name: string, from = rows) =>
      pick(from, name, 'Workspace', 'x');
    expect(find('shop').id).toBe('w1');
    expect(find('w2').name).toBe('Bench');
    expect(() => find('nope')).toThrow('There is no Workspace "nope"');
    expect(() => find('shop', [shop, { ...shop, id: 'w3' }])).toThrow(
      /More than one/,
    );
  });
});
