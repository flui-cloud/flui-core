import {
  HEADROOM_MI,
  IdleFacts,
  activitySaid,
  agentsSaid,
  foldersSaid,
  copyDue,
  hasRoom,
  idleAnswer,
  namedRunning,
  nextOccurrence,
  openingCommand,
  overdue,
  prepareMs,
} from './workspaces.core';

const ROME = 'Europe/Rome';
const at = (iso: string) => new Date(iso);
const next = (cron: string, after: string, tz = ROME) =>
  nextOccurrence(cron, tz, at(after))?.toISOString();

describe('When a scheduled job runs', () => {
  it('keeps its hour on the clock across both changes of the hour', () => {
    expect(next('0 9 * * *', '2027-03-27T08:30:00Z')).toBe(
      '2027-03-28T07:00:00.000Z',
    );
    expect(next('0 9 * * *', '2027-10-30T07:30:00Z')).toBe(
      '2027-10-31T08:00:00.000Z',
    );
  });

  it('runs an hour later on the night its time does not exist', () => {
    const first = next('30 2 * * *', '2027-03-27T12:00:00Z');
    expect(first).toBe('2027-03-28T01:30:00.000Z');
    expect(next('30 2 * * *', first!)).toBe('2027-03-29T00:30:00.000Z');
  });

  it('runs once on the night its time comes twice', () => {
    const first = next('30 2 * * *', '2027-10-30T12:00:00Z');
    expect(first).toBe('2027-10-31T00:30:00.000Z');
    expect(next('30 2 * * *', first!)).toBe('2027-11-01T01:30:00.000Z');
  });

  it('follows the time zone it was made for', () => {
    expect(next('0 9 * * *', '2027-01-10T00:00:00Z', 'Asia/Tokyo')).toBe(
      '2027-01-11T00:00:00.000Z',
    );
  });

  it('gives no time for a schedule or a time zone it cannot read', () => {
    expect(nextOccurrence('hourly-ish', ROME, new Date())).toBeNull();
    expect(nextOccurrence('0 9 * * *', 'Mars/Olympus', new Date())).toBeNull();
  });
});

describe('After Flui was off', () => {
  it('keeps the last appointment gone by and counts the ones before it', () => {
    expect(
      overdue(
        '0 * * * *',
        ROME,
        at('2027-01-10T08:00:00Z'),
        at('2027-01-10T11:20:00Z'),
      ),
    ).toEqual({ latest: at('2027-01-10T11:00:00Z'), skipped: 3 });
  });

  it('leaves alone one that is still to come', () => {
    const due = at('2027-01-10T12:00:00Z');
    expect(
      overdue('0 12 * * *', 'UTC', due, at('2027-01-10T11:58:00Z')),
    ).toEqual({ latest: due, skipped: 0 });
  });

  it('comes back to the present after a long absence', () => {
    const { latest } = overdue(
      '* * * * *',
      'UTC',
      at('2027-01-01T00:00:00Z'),
      at('2027-01-10T11:20:30Z'),
    );
    expect(latest).toEqual(at('2027-01-10T11:20:00Z'));
  });
});

describe('How early a Workspace is started for a job', () => {
  it('follows how long its last start took, within limits', () => {
    expect(prepareMs(null)).toBe(120_000);
    expect(prepareMs(10)).toBe(120_000);
    expect(prepareMs(120)).toBe(240_000);
    expect(prepareMs(3_000)).toBe(600_000);
  });
});

describe('Whether an unused Workspace is turned off', () => {
  const now = at('2027-01-10T12:00:00Z');
  const facts: IdleFacts = {
    status: 'running',
    keepOn: false,
    idleMinutes: 30,
    lastUsedAt: at('2027-01-10T11:29:00Z'),
    uses: 0,
    busy: [],
    nextJobAt: null,
    prepareMs: 120_000,
  };

  it.each<[string, Partial<IdleFacts>, string]>([
    ['nobody used it for long enough', {}, 'stop'],
    ['not yet', { lastUsedAt: at('2027-01-10T11:31:00Z') }, 'wait'],
    ['a terminal or a job holds it', { uses: 1 }, 'used'],
    ['a program runs in it, however quiet', { busy: ['claude'] }, 'used'],
    ['what runs in it is not known', { busy: null }, 'wait'],
    ['its owner keeps it on', { keepOn: true }, 'wait'],
    [
      'a job is about to need it',
      { nextJobAt: at('2027-01-10T12:02:30Z') },
      'wait',
    ],
    ['a job is far away', { nextJobAt: at('2027-01-10T13:00:00Z') }, 'stop'],
    ['it is not on', { status: 'starting' }, 'wait'],
  ])('%s', (_name, over, answer) => {
    expect(idleAnswer({ ...facts, ...over }, now)).toBe(answer);
  });
});

describe('Whether a server has room for one', () => {
  const need = { memoryMi: 512, cpu: 100 };
  const room = { reservableMi: 4_000, reservableCpu: 1_000, freeMi: 4_000 };

  it('leaves memory free beside what the Workspace reserves', () => {
    expect(hasRoom(room, need)).toBe(true);
    expect(hasRoom({ ...room, freeMi: 512 + HEADROOM_MI - 1 }, need)).toBe(
      false,
    );
    expect(hasRoom({ ...room, reservableMi: 511 }, need)).toBe(false);
    expect(hasRoom({ ...room, reservableCpu: 99 }, need)).toBe(false);
  });

  it('goes by what is reserved when the server does not report', () => {
    expect(hasRoom({ ...room, freeMi: null }, need)).toBe(true);
  });
});

describe('What a terminal may start with', () => {
  it('is one of the agents Flui knows, and nothing written by the page', () => {
    expect(openingCommand({ do: 'install', agent: 'codex' })).toBe(
      'workspace-client install codex',
    );
    expect(openingCommand({ do: 'run', agent: 'claude' })).toBe('claude');
    expect(
      openingCommand({ do: 'run', agent: 'rm -rf /' as never }),
    ).toBeNull();
    expect(
      openingCommand({ do: 'run', agent: 'toString' as never }),
    ).toBeNull();
  });
});

describe('When the daily backup is due', () => {
  const now = at('2027-01-12T08:00:00Z');
  const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000);
  const used = { generation: 1, lastUsedAt: hoursAgo(1), lastBackupAt: null };
  const last = (status: 'running' | 'done' | 'failed', hours: number) => ({
    status,
    createdAt: hoursAgo(hours),
  });

  it.each([
    ['the first one', used, null, true],
    ['never turned on', { ...used, generation: 0 }, null, false],
    ['one is being made', used, last('running', 30), false],
    ['a day went by', used, last('done', 24), true],
    ['less than a day', used, last('done', 23), false],
    [
      'not used since',
      { ...used, lastBackupAt: hoursAgo(0.5) },
      last('done', 48),
      false,
    ],
    ['soon after a failure', used, last('failed', 5), false],
    ['six hours after a failure', used, last('failed', 6), true],
  ])('%s', (_name, workspace, previous, due) => {
    expect(copyDue(workspace, previous, now)).toBe(due);
  });
});

describe('What is said to be running', () => {
  it.each([
    [['bash', 'claude'], ['claude']],
    [['bash', 'sleep', 'workspace-job'], ['sleep']],
    [['bash', 'workspace-job'], []],
    [['bash'], ['bash']],
    [[], []],
  ])('%j is told as %j', (busy, told) => {
    expect(namedRunning(busy)).toEqual(told);
  });
});

describe('What a Workspace answers', () => {
  it('is cut to the shape and size that is expected', () => {
    const said = activitySaid(
      JSON.stringify({
        busy: ['a'.repeat(9_000), { x: 1 }, ...Array(50).fill('b')],
        terminals: [
          { name: 'main', attached: true, more: 'x' },
          { name: 'claude', attached: false, state: 'waiting' },
          { name: 'codex', attached: false, state: '<b>' },
          { name: '<b>', attached: true },
          null,
        ],
        extra: 'x',
      }),
    );
    expect(said.busy).toHaveLength(19);
    expect(said.busy[0]).toHaveLength(40);
    expect(said.terminals).toEqual([
      { name: 'main', attached: true, state: undefined },
      { name: 'claude', attached: false, state: 'waiting' },
      { name: 'codex', attached: false, state: undefined },
    ]);
    expect(Object.keys(said)).toEqual(['busy', 'terminals']);
  });

  it('is refused when it is something else', () => {
    expect(() => activitySaid('{}')).toThrow();
    expect(() => activitySaid('not json')).toThrow();
    expect(() => foldersSaid('null')).toThrow();
    expect(agentsSaid('null')).toEqual({});
  });

  it('names only known agents, and folders of the files', () => {
    expect(
      agentsSaid('{"claude":"2.1.0","codex":"","evil":"1","pi":{"a":1}}'),
    ).toEqual({ claude: '2.1.0', codex: 'installed', pi: 'installed' });
    expect(
      foldersSaid('[{"path":"/etc"},{"path":"/work/a","branch":7,"x":1}]'),
    ).toEqual([
      { path: '/work/a', repository: false, branch: null, copyOf: null },
    ]);
  });
});
