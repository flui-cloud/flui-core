jest.mock('chalk', () => {
  const same = (text: string) => text;
  return {
    __esModule: true,
    default: { cyan: same, green: same, red: same, yellow: same },
  };
});
jest.mock('@oclif/core', () => ({
  Flags: { string: () => ({}), integer: () => ({}) },
}));
jest.mock('./agent-requests', () => ({}));
jest.mock('./project-client', () => ({}));
jest.mock('./resolve-app', () => ({}));

import {
  OperatorRunView,
  OperatorView,
  operatorBody,
  operatorsTable,
  outcomeOf,
  pickOperator,
  runLines,
} from './operators';

const operator = (over: Partial<OperatorView> = {}): OperatorView => ({
  id: 'o1',
  name: 'Shop on call',
  applications: [{ id: 'a1', name: 'shop' }],
  projects: [{ id: 'p1', name: 'web' }],
  watches: ['crash'],
  actions: [],
  limits: {
    runsPerDay: 20,
    tokensPerDay: 300_000,
    triesPerProblem: 2,
    pauseMinutes: 30,
  },
  today: { runs: 3, tokens: 100 },
  working: false,
  ...over,
});

const run = (over: Partial<OperatorRunView> = {}): OperatorRunView => ({
  id: 'r1',
  operatorName: 'Shop on call',
  application: { id: 'a1', name: 'shop' },
  trigger: { kind: 'crash', title: 'It stopped' },
  status: 'done',
  looked: [{ label: 'Its logs', ok: false }],
  createdAt: '2026-12-27T10:00:00.000Z',
  ...over,
});

const request = (over: object) => ({
  id: 'q1',
  status: 'CONSUMED',
  open: false,
  sentence: 'restart shop',
  ...over,
});

describe('flui operators', () => {
  it('says what each looks after and that it may change nothing', () => {
    const table = operatorsTable([operator()]);
    expect(table).toContain('shop, web (project)');
    expect(table).toContain('nothing');
    expect(table).toContain('3/20 runs');
    expect(table).toContain('on watch');
  });

  it('sends only what was passed', async () => {
    const find = {
      app: (n: string) => Promise.resolve(`app-${n}`),
      project: (n: string) => Promise.resolve(`project-${n}`),
    };
    expect(await operatorBody({}, find)).toEqual({});
    expect(
      await operatorBody(
        { app: ['shop'], project: ['web'], may: ['restart'], tries: 1 },
        find,
      ),
    ).toEqual({
      applicationIds: ['app-shop'],
      projectIds: ['project-web'],
      actions: ['restart'],
      limits: { triesPerProblem: 1 },
    });
  });

  it('tells the result Flui checked, not the word of the Operator', () => {
    expect(outcomeOf(run({ request: request({ open: true }) }))).toContain(
      'needs your answer',
    );
    expect(
      outcomeOf(run({ request: request({ command: { status: 'FAILED' } }) })),
    ).toContain('did not work');
    expect(outcomeOf(run({ status: 'skipped', reason: 'gave_up' }))).toBe(
      'skipped: it came back after every try',
    );
  });

  it('leads to the answer when one is needed', () => {
    const text = runLines(run({ request: request({ open: true }) }));
    expect(text).toContain('Its logs (not readable)');
    expect(text).toContain('flui agent request q1');
  });

  it('refuses a name two of them have', () => {
    const two = [operator(), operator({ id: 'o2' })];
    expect(() => pickOperator(two, 'shop on call')).toThrow('Use the ID');
    expect(pickOperator(two, 'o2').id).toBe('o2');
    expect(() => pickOperator(two, 'other')).toThrow('no Operator');
  });
});
