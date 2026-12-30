jest.mock('chalk', () => {
  const same = (text: string) => text;
  return {
    __esModule: true,
    default: { green: same, yellow: same, red: same },
  };
});
jest.mock('@oclif/core', () => ({ Errors: { CLIError: Error } }));

import {
  AgentRequestView,
  followRequest,
  isOver,
  permissionTable,
  requestLines,
  requestTable,
  stageOf,
} from './agent-requests';

const request = (over: Partial<AgentRequestView> = {}): AgentRequestView => ({
  id: 'r-1',
  status: 'PENDING',
  open: true,
  action: 'POST /applications/:appId/restart',
  sentence: 'Restart shop',
  parameters: [],
  createdAt: '2026-12-27T10:00:00Z',
  ...over,
});
const command = (status: string, finished: boolean, message?: string) => ({
  id: 'c-1',
  status,
  finished,
  message,
});

describe('where a request stands', () => {
  it.each([
    [request(), 'waiting for an answer', false],
    [request({ open: false }), 'expired', true],
    [request({ status: 'DENIED', open: false }), 'denied', true],
    [
      request({
        status: 'APPROVED',
        open: false,
        command: command('AUTHORIZED', false),
      }),
      'allowed',
      false,
    ],
    [
      request({
        status: 'APPROVED',
        open: false,
        command: command('OBSERVING', false),
      }),
      'checking',
      false,
    ],
    [
      request({
        status: 'CONSUMED',
        open: false,
        command: command('SUCCEEDED', true),
      }),
      'done',
      true,
    ],
    [
      request({
        status: 'APPROVED',
        open: false,
        command: command('UNCERTAIN', false),
      }),
      'needs a check',
      true,
    ],
  ])('%#: %s', (r, stage, over) => {
    expect(stageOf(r)).toBe(stage);
    expect(isOver(r)).toBe(over);
  });

  it('is not called done because it was allowed', () => {
    const allowed = request({ status: 'APPROVED', open: false });
    expect(stageOf(allowed)).toBe('allowed');
    expect(isOver(allowed)).toBe(false);
  });
});

describe('following a request', () => {
  it('only reads, and stops at the outcome', async () => {
    const answers = [
      request(),
      request({
        status: 'APPROVED',
        open: false,
        command: command('RUNNING', false),
      }),
      request({
        status: 'APPROVED',
        open: false,
        command: command('RUNNING', false),
      }),
      request({
        status: 'CONSUMED',
        open: false,
        command: command('SUCCEEDED', true, 'Restarted: 2 of 2 copies ready.'),
      }),
    ];
    const get = jest.fn(async () => answers.shift());
    const seen: string[] = [];
    const end = await followRequest({ get } as never, 'r-1', {
      timeoutMs: 5000,
      intervalMs: 1,
      onChange: (r) => seen.push(stageOf(r)),
    });
    expect(end.command?.message).toBe('Restarted: 2 of 2 copies ready.');
    expect(seen).toEqual(['waiting for an answer', 'running', 'done']);
    expect(get).toHaveBeenCalledTimes(4);
  });

  it('gives up after the time it was given, saying where it stood', async () => {
    const get = jest.fn(async () => request());
    const end = await followRequest({ get } as never, 'r-1', {
      timeoutMs: 5,
      intervalMs: 1,
    });
    expect(isOver(end)).toBe(false);
  });
});

it('prints what was asked, on what, and what came of it', () => {
  const lines = requestLines(
    request({
      status: 'CONSUMED',
      open: false,
      parameters: [{ name: 'replicas', value: '3' }],
      target: {
        type: 'application',
        id: 'a-1',
        name: 'shop',
        projectName: 'store',
        clusterName: 'main',
      },
      requester: { keyName: 'laptop' },
      command: command('SUCCEEDED', true, 'Running: 3 of 3 copies ready.'),
    }),
  ).join('\n');
  expect(lines).toContain('application shop (store on main)');
  expect(lines).toMatch(/replicas\s+3/);
  expect(lines).toContain('Running: 3 of 3 copies ready.');
  expect(lines).toContain('laptop');
});

it('prints where a copy goes and what to know before allowing it', () => {
  const place = { project: 'Lab', cluster: 'paris' };
  const lines = requestLines(
    request({
      destination: { ...place, sameAsOriginal: false },
      risks: [
        { code: 'a', message: 'Data is copied.', level: 'risk' },
        { code: 'b', message: 'It uses room.', level: 'note' },
      ],
    }),
  ).join('\n');
  expect(lines).toMatch(
    /Goes to\s+Lab on paris, not where the original is\nRisk\s+Data is copied\.\nNote\s+It uses room\./,
  );
  const same = request({ destination: { ...place, sameAsOriginal: true } });
  expect(requestLines(same).join('\n')).toMatch(/Goes to\s+Lab on paris$/m);
  expect(requestLines(request()).join('\n')).not.toMatch(/Goes to|Risk/);
});

it('lists requests and permissions as tables', () => {
  expect(requestTable([request()])).toContain('waiting for an answer');
  const table = permissionTable([
    {
      id: 'p-1',
      sentence: 'Change the copies of shop',
      limits: { replicas: 3 },
      createdAt: '2026-12-27T10:00:00Z',
    },
  ]);
  expect(table).toContain('Change the copies of shop (replicas up to 3)');
  expect(table).toContain('never');
});
