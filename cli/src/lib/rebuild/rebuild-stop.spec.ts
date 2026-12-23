import { stopLines } from './rebuild-stop';

const base = {
  index: 8,
  stepId: 'plan' as const,
  resume: 'flui --profile rebuilt env rebuild',
  byHand: 'flui --profile rebuilt cluster rebuild-control --plan',
  roomOnly: false,
};

describe('stopLines', () => {
  it('gives one way on when room is the only reason', () => {
    const lines = stopLines({ ...base, roomOnly: true });
    expect(lines.join('\n')).toContain(
      'Or go on as it is: flui --profile rebuilt env rebuild --force.',
    );
    expect(lines.join('\n')).not.toMatch(/By hand|did not finish/);
  });

  it('says the sign-in is taken again from its own step', () => {
    expect(stopLines({ ...base, index: 5, stepId: 'login' })).toEqual([
      'The sign-in in the browser was not finished.',
      'Run flui --profile rebuilt env rebuild again: it goes on from step 5, the sign-in.',
    ]);
  });

  it('names the step to go on from and the command for it otherwise', () => {
    expect(stopLines(base)).toEqual([
      'Step 8 did not finish. Once the reason above is dealt with, run flui --profile rebuilt env rebuild: it goes on from step 8.',
      'By hand: flui --profile rebuilt cluster rebuild-control --plan',
    ]);
  });
});
