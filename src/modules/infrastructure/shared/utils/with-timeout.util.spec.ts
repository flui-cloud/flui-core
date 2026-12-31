import { answerWithin } from './with-timeout.util';

describe('answerWithin', () => {
  it('passes on the answer and the error of the work itself', async () => {
    await expect(answerWithin(Promise.resolve(7), 50)).resolves.toBe(7);
    const refused = Object.assign(new Error('not found'), { code: 404 });
    await expect(answerWithin(Promise.reject(refused), 50)).rejects.toBe(
      refused,
    );
  });

  it('is an error once nothing came in time', async () => {
    await expect(answerWithin(new Promise(() => {}), 20)).rejects.toThrow(
      'no answer within 0.02 s',
    );
  });
});
