import type { PlatformDatabasesView } from 'src/modules/platform-databases/platform-databases.core';
import { followMove } from './platform-databases-move';

const STARTED = '2027-01-02T03:00:00.000Z';
const seen = (
  state: string,
  startedAt = STARTED,
  says = 'Copying the files.',
) => ({ move: { state, says, startedAt } }) as unknown as PlatformDatabasesView;

const following = (answers: Array<PlatformDatabasesView | Error>) => {
  const lines: string[] = [];
  let clock = Date.parse(STARTED);
  let at = 0;
  return {
    lines,
    on: {
      view: async () => {
        const next = answers[Math.min(at++, answers.length - 1)];
        if (next instanceof Error) throw next;
        return next;
      },
      log: (line: string) => void lines.push(line),
      sleep: async (ms: number) => void (clock += ms),
      now: () => clock,
    },
  };
};

describe('following the move of the databases', () => {
  it('goes on while Flui is off, until it says how it ended', async () => {
    const { on, lines } = following([
      seen('moving'),
      new Error('ECONNREFUSED'),
      seen('moved'),
    ]);
    expect((await followMove(STARTED, on))?.move?.state).toBe('moved');
    expect(lines).toEqual([
      'Copying the files',
      'Flui is off while its databases move',
    ]);
  });

  it('does not take the end of an earlier move for the end of this one', async () => {
    const { on } = following([
      seen('back', '2027-01-01T10:00:00.000Z'),
      seen('moved'),
    ]);
    expect((await followMove(STARTED, on))?.move?.state).toBe('moved');
  });

  it.each(['refused', 'back', 'stuck'])('stops at %s', async (state) => {
    const { on } = following([seen(state)]);
    expect((await followMove(STARTED, on))?.move?.state).toBe(state);
  });

  it('gives up when Flui never comes back', async () => {
    const { on } = following([new Error('ECONNREFUSED')]);
    expect(await followMove(STARTED, on)).toBeNull();
  });
});
