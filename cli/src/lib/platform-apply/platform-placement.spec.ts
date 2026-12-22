import { platformPlacementWarning } from './platform-placement';

describe('platformPlacementWarning', () => {
  it('warns when the restored platform backup writes only at the provider the installation now runs on', () => {
    const w = platformPlacementWarning('scaleway', [
      'p1|scaleway_object_storage|false',
    ]);
    expect(w).toContain('writes only to scaleway');
    expect(w).toContain('flui backup policy accept-same-provider p1');
  });

  it('stays quiet when a destination is elsewhere, cannot be placed, or the risk was accepted', () => {
    expect(
      platformPlacementWarning('scaleway', [
        'p1|scaleway_object_storage|false',
        'p1|hetzner_object_storage|false',
      ]),
    ).toBeNull();
    expect(platformPlacementWarning('scaleway', ['p1|minio|false'])).toBeNull();
    expect(
      platformPlacementWarning('scaleway', ['p1|scaleway_object_storage|true']),
    ).toBeNull();
    expect(platformPlacementWarning('scaleway', [])).toBeNull();
  });
});
