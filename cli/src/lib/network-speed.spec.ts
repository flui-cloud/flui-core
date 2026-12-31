jest.mock('chalk', () => {
  const same = (text: string) => text;
  const chalk: any = new Proxy(same, { get: () => chalk });
  return { __esModule: true, default: chalk };
});

import { linkLines, linkRows } from './network-speed';

const speed = {
  places: [
    { id: 'a', name: 'main', provider: 'hetzner', region: 'nbg1' },
    { id: 'b', name: 'edge', provider: 'vultr', region: 'fra' },
    { id: 'c', name: 'far', provider: 'aws', region: 'us-east-1' },
  ],
  links: [
    { id: 'a_b', from: 'a', to: 'b' },
    { id: 'a_c', from: 'a', to: 'c' },
    { id: 'b_c', from: 'b', to: 'c' },
  ],
  left: 0,
};
const sample = (link: string, ms: number | null, lost = 0) => ({
  link,
  at: '2026-12-30T20:00:00Z',
  ms,
  spread: 0.2,
  sent: 5,
  lost,
});

describe('the speed of the network', () => {
  const lines = linkLines(
    linkRows(speed, [
      sample('a_b', 9),
      sample('a_b', 4.3, 1),
      sample('a_c', null, 5),
    ]),
  );

  it('is the last measure, with what was lost in the day', () => {
    expect(lines[0]).toContain('main and edge');
    expect(lines[0]).toContain('4.3 ms');
    expect(lines[0]).toContain('10% lost');
  });

  it('tells no answer from not measured', () => {
    expect(lines[1]).toContain('no answer');
    expect(lines[2]).toContain('not measured yet');
  });
});
