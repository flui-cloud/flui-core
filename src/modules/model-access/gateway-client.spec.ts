import axios from 'axios';
import { GatewayClient } from './gateway-client';

describe('the count of the month', () => {
  const post = jest.fn();
  const clientWith = (keys: object[]) => {
    const get = jest.fn(async () => ({ data: { keys, total_pages: 1 } }));
    jest.spyOn(axios, 'create').mockReturnValue({ get, post } as never);
    return new GatewayClient('http://gateway', 'master');
  };

  beforeEach(() => {
    post.mockReset();
    jest.useFakeTimers({ now: new Date('2027-02-01T00:04:00Z') });
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('turns what was spent back into tokens', async () => {
    const until = '2027-03-01T00:00:00Z';
    const months = await clientWith([
      { user_id: 'flui-a', spend: 1.24, budget_reset_at: until },
      { user_id: null, spend: 5 },
    ]).months();
    expect([...months]).toEqual([['flui-a', { tokens: 1_240_000, until }]]);
  });

  it('takes the larger of two keys while one is being replaced', async () => {
    const months = await clientWith([
      { user_id: 'flui-a', spend: 0.002 },
      { user_id: 'flui-a', spend: 0.001 },
    ]).months();
    expect(months.get('flui-a')?.tokens).toBe(2000);
  });

  it('does not carry a month that is over into the next one', async () => {
    const client = clientWith([
      {
        key_alias: 'flui-a-1',
        user_id: 'flui-a',
        spend: 1.24,
        budget_reset_at: '2027-02-01T00:00:00Z',
      },
    ]);
    expect((await client.months()).get('flui-a')).toEqual({
      tokens: 0,
      until: null,
    });
    expect((await client.present()).keys[0].spent).toBe(0);
  });

  it('says when a count starts again only for a new key', async () => {
    const key = {
      alias: 'flui-a-1',
      owner: 'flui-a',
      secret: 'sk',
      models: ['m'],
      budget: null,
      requestsPerMinute: null,
    };
    await clientWith([]).apply({
      addModels: [],
      removeModels: [],
      removeKeys: [],
      addKeys: [{ ...key, spent: 0 }],
      updateKeys: [key],
    });
    const sent = new Map(post.mock.calls as [string, object][]);
    expect(sent.get('/key/generate')).toMatchObject({ budget_duration: '1mo' });
    expect(sent.get('/key/update')).not.toHaveProperty('budget_duration');
  });
});
