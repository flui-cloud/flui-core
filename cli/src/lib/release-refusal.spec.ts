import { ApiClient } from './api-client';
import { beingDeletedMessage, isLeavingStatus } from './release-refusal';

const normalized = (data: unknown) =>
  (
    new ApiClient({ baseUrl: 'https://api.example.test' }) as unknown as {
      normalizeError: (e: unknown) => Error;
    }
  ).normalizeError({ message: 'x', response: { status: 409, data } }).message;

describe('releasing on an application that is being deleted', () => {
  it('keeps what the server said and adds what to do', () => {
    const text = normalized({
      code: 'APP_BEING_DELETED',
      message: 'shop is being deleted, so nothing can be released on it.',
    });
    expect(text).toContain('shop is being deleted');
    expect(text).toContain('flui app list');
  });

  it('leaves any other refusal as it is', () => {
    expect(normalized({ code: 'OTHER', message: 'no' })).toBe('no');
    expect(beingDeletedMessage(null, 'no')).toBeNull();
  });

  it('recognises the status while a deploy is being followed', () => {
    expect(isLeavingStatus('deleting')).toBe(true);
    expect(isLeavingStatus('DELETED')).toBe(true);
    expect(isLeavingStatus('running')).toBe(false);
    expect(isLeavingStatus(undefined)).toBe(false);
  });
});
