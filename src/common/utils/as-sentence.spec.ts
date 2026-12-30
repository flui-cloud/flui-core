import { asSentence } from './as-sentence';

describe('asSentence', () => {
  it('adds a full stop only where one is missing', () => {
    expect(asSentence('server is locked ')).toBe('server is locked.');
    expect(asSentence('It may still be there.')).toBe('It may still be there.');
  });
});
