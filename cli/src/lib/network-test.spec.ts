import { SpeedTest, linkNamed, runSpeedTest, testLines } from './network-test';

const speed = {
  places: ['shop', 'edge', 'far'].map((name, i) => ({
    id: String(i),
    name,
    provider: 'hetzner',
    region: 'nbg1',
  })),
  links: [
    { id: '0_1', from: '0', to: '1' },
    { id: '0_2', from: '0', to: '2' },
    { id: '1_2', from: '1', to: '2' },
  ],
  left: 0,
};
const ended: SpeedTest = {
  id: 'mine',
  link: '0_1',
  endedAt: 'now',
  forth: 1234,
  back: 7.25,
  problem: null,
};

describe('flui network speed --test', () => {
  it('finds the link whichever way the two are named', () => {
    const link = { id: '0_1', from: 'shop', to: 'edge' };
    expect(linkNamed(speed, 'shop,edge')).toEqual(link);
    expect(linkNamed(speed, 'edge, shop')).toEqual(link);
  });

  it('says what it knows when a name is wrong or missing', () => {
    expect(() => linkNamed(speed, 'shop,nope')).toThrow('shop, edge, far');
    expect(() => linkNamed(speed, 'shop')).toThrow('Name two');
    expect(() => linkNamed(speed, 'shop,shop')).toThrow('Name two');
  });

  it('starts one test and waits for that one to end', async () => {
    const answers = [{ last: [{ ...ended, id: 'older' }] }, { last: [ended] }];
    const api = {
      post: jest.fn(async () => ({ id: 'mine' }) as any),
      get: jest.fn(async () => answers.shift() as any),
    };
    expect(await runSpeedTest(api, '', '0_1', 1)).toEqual(ended);
    expect(api.post).toHaveBeenCalledTimes(1);
  });

  it('shows what each way carried, or why it did not', () => {
    const link = linkNamed(speed, 'shop,edge');
    expect(testLines(link, ended)).toEqual([
      'shop to edge  1.2 Gbit/s',
      'edge to shop  7.3 Mbit/s',
    ]);
    expect(
      testLines(link, { ...ended, forth: null, back: null, problem: 'No' }),
    ).toEqual(['No']);
  });
});
