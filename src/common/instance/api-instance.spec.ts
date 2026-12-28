import {
  API_APPLICATION_NAME,
  API_INSTANCE_ID,
  instanceIdFor,
  instanceOfApplicationName,
} from './api-instance';

describe('the name of a copy of the API', () => {
  it('is another one after it is started again in the same pod', () => {
    expect(instanceIdFor('flui-api-0')).not.toBe(instanceIdFor('flui-api-0'));
    let again = API_INSTANCE_ID;
    jest.isolateModules(() => {
      again = jest.requireActual('./api-instance').API_INSTANCE_ID;
    });
    expect(again).not.toBe(API_INSTANCE_ID);
  });

  it('keeps what tells it apart whatever the length of its host', () => {
    const host = `${'a-very-long-name-'.repeat(6)}7d9f8b6c5-x2k4q`;
    const [one, other] = [instanceIdFor(host), instanceIdFor(host)];
    for (const id of [one, other]) {
      expect(Buffer.byteLength(`flui-api:${id}`)).toBeLessThanOrEqual(63);
      expect(id).toContain('-x2k4q:');
      expect(id).toMatch(/\.[0-9a-f]{8}$/);
    }
    expect(one).not.toBe(other);
  });

  it('is the one its sessions show', () => {
    expect(instanceOfApplicationName(API_APPLICATION_NAME)).toBe(
      API_INSTANCE_ID,
    );
  });
});
