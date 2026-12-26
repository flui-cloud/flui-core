import { withGuestStorage } from './guest-runtime';

describe('where the volumes of a new application go', () => {
  const volumes = [
    { name: 'data', mountPath: '/data' },
    { name: 'copies', mountPath: '/copies', storageClass: 'flui-replicated' },
  ];

  it('puts a guest’s on the storage whose ceiling is enforced', () => {
    expect(
      withGuestStorage(volumes, 'guests', 'guests').map((v) => v.storageClass),
    ).toEqual(['flui-local', 'flui-replicated']);
  });

  it('leaves every other cluster, and an instance without guests, as they are', () => {
    expect(withGuestStorage(volumes, 'mine', 'guests')).toEqual(volumes);
    expect(withGuestStorage(volumes, 'mine', null)).toEqual(volumes);
  });
});
