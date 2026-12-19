import { RefusingPlan, blockingRefusals } from './rebuild-refusals';

const ROOM = 'The destination does not have room for all 2 applications';

function plan(over: Partial<RefusingPlan> = {}): RefusingPlan {
  return { refusals: [ROOM], capacityRefusal: ROOM, ...over };
}

describe('blockingRefusals', () => {
  it('keeps the capacity refusal without --force', () => {
    expect(blockingRefusals(plan(), false)).toEqual([ROOM]);
  });

  it('passes over the capacity refusal alone with --force', () => {
    expect(blockingRefusals(plan(), true)).toEqual([]);
    expect(
      blockingRefusals(plan({ refusals: ['still reachable', ROOM] }), true),
    ).toEqual(['still reachable']);
  });

  it('keeps every refusal from an API that does not name the capacity one', () => {
    expect(
      blockingRefusals(plan({ capacityRefusal: undefined }), true),
    ).toEqual([ROOM]);
  });
});
