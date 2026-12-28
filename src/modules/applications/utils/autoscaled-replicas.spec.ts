import { fixedCountRefusal, startingCount } from './autoscaled-replicas';

const range = { enabled: true, minReplicas: 3, maxReplicas: 6 };
const queue = {
  enabled: true,
  queue: {
    account: 'A',
    stream: 's',
    consumer: 'c',
    lagThreshold: 5,
    min: 0,
    max: 4,
  },
};

describe('a fixed number of copies while autoscaling is on', () => {
  it('is refused, naming the range that rules', () => {
    expect(fixedCountRefusal({ scaling: range, replicas: 3 })).toContain(
      'from 3 to 6, following its load',
    );
    expect(fixedCountRefusal({ scaling: queue, replicas: 1 })).toContain(
      'from 0 to 4, following its queue',
    );
  });

  it('sends a stopped application to start instead', () => {
    expect(fixedCountRefusal({ scaling: range, replicas: 0 })).toContain(
      'Start it',
    );
  });

  it('is free with autoscaling off, or where copies keep their own data', () => {
    expect(fixedCountRefusal({ scaling: null, replicas: 1 })).toBeNull();
    expect(
      fixedCountRefusal({ scaling: { ...range, enabled: false } }),
    ).toBeNull();
    expect(
      fixedCountRefusal({ scaling: range, workloadKind: 'StatefulSet' }),
    ).toBeNull();
  });
});

describe('starting a stopped application', () => {
  it('comes back at one copy, or at the least its range allows', () => {
    expect(startingCount({ replicas: 0 })).toBe(1);
    expect(startingCount({ replicas: 4 })).toBe(4);
    expect(startingCount({ replicas: 0, scaling: range })).toBe(3);
    expect(startingCount({ replicas: 9, scaling: range })).toBe(6);
    expect(startingCount({ replicas: 0, scaling: queue })).toBe(1);
  });
});
