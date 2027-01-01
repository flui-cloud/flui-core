import { KeptAnswers } from './kept-answers';

const settled = () => new Promise((resolve) => setImmediate(resolve));

describe('the answers kept from a provider', () => {
  let now = 0;
  const failed = jest.fn();

  beforeEach(() => {
    now = 1_000_000;
    failed.mockClear();
    jest.spyOn(Date, 'now').mockImplementation(() => now);
  });
  afterEach(() => jest.restoreAllMocks());

  const answers = () => new KeptAnswers<string>(1000, 200, failed);

  it('reads once for everybody who asks together, and again once it is old', async () => {
    const read = jest.fn(async () => 'list');
    const kept = answers();
    await expect(
      Promise.all([kept.get('a', read), kept.get('a', read)]),
    ).resolves.toEqual(['list', 'list']);
    await kept.get('a', read);
    expect(read).toHaveBeenCalledTimes(1);
    now += 1001;
    await kept.get('a', read);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('leaves a failed reading alone for a while and keeps what it had', async () => {
    const read = jest
      .fn<Promise<string>, []>()
      .mockResolvedValueOnce('old')
      .mockRejectedValueOnce(new Error('no answer'))
      .mockResolvedValueOnce('new');
    const kept = answers();
    await kept.get('a', read);
    now += 1001;
    await expect(kept.get('a', read)).resolves.toBe('old');
    await expect(kept.get('a', read)).resolves.toBe('old');
    expect(read).toHaveBeenCalledTimes(2);
    expect(failed).toHaveBeenCalledWith(
      'a',
      expect.objectContaining({ message: 'no answer' }),
    );
    now += 201;
    await expect(kept.get('a', read)).resolves.toBe('new');
  });

  it('asks again soon for an answer with something missing', async () => {
    const read = jest
      .fn<Promise<string>, []>()
      .mockResolvedValueOnce('')
      .mockResolvedValueOnce('whole');
    const kept = new KeptAnswers<string>(1000, 200, failed, (v) => v !== '');
    await expect(kept.get('a', read)).resolves.toBe('');
    now += 199;
    await expect(kept.get('a', read)).resolves.toBe('');
    now += 2;
    await expect(kept.get('a', read)).resolves.toBe('whole');
    now += 999;
    await kept.get('a', read);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('stops waiting for a slow reading, once for everybody, and gives it to the next ones', async () => {
    const late: { answer?: (value: string) => void } = {};
    const read = jest.fn(
      () => new Promise<string>((resolve) => (late.answer = resolve)),
    );
    const kept = answers();
    await expect(kept.get('a', read, 5)).resolves.toBeUndefined();
    await expect(kept.get('a', read, 60_000)).resolves.toBeUndefined();
    late.answer?.('late');
    await settled();
    await expect(kept.get('a', read, 5)).resolves.toBe('late');
    expect(read).toHaveBeenCalledTimes(1);
  });
});
