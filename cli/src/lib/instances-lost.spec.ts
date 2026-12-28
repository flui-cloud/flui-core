import { instancesLost } from './instances-lost';

const api = (get: () => Promise<unknown>) => ({ get }) as never;

describe('what a cluster takes along', () => {
  it('names the temporary instances on it', async () => {
    const get = jest.fn(async () => ({
      temporaryInstances: [{ name: 'Shop (k3x9q2)' }],
    }));
    expect((await instancesLost(api(get), 'c1')).join('\n')).toContain(
      'Shop (k3x9q2)',
    );
    expect(get).toHaveBeenCalledWith(
      '/infrastructure/clusters/c1/deletion-preview',
    );
  });

  it('says nothing when there are none, or the API does not know of any', async () => {
    const none = async () => ({ temporaryInstances: [] });
    const older = async () => {
      throw { statusCode: 404 };
    };
    expect(await instancesLost(api(none), 'c1')).toEqual([]);
    expect(await instancesLost(api(older), 'c1')).toEqual([]);
  });

  it('says it could not tell, rather than that there are none', async () => {
    const down = async () => {
      throw new Error('timeout');
    };
    expect((await instancesLost(api(down), 'c1')).join()).toContain(
      'Could not read',
    );
  });
});
