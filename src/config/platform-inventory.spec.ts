import { manifestImages, platformImageInventory } from './platform-inventory';

describe('the platform image inventory', () => {
  it('pins every image the API runs by digest', () => {
    const images = platformImageInventory();
    expect(images.length).toBeGreaterThan(20);
    for (const image of images) {
      expect(image).toMatch(
        /^[a-z0-9./_-]+:[A-Za-z0-9._+-]+@sha256:[a-f0-9]{64}$/,
      );
    }
  });

  it('lists each image once, sorted', () => {
    const images = platformImageInventory();
    expect(new Set(images).size).toBe(images.length);
    expect([...images].sort((a, b) => a.localeCompare(b))).toEqual(images);
  });

  it('reads the images of manifest files and leaves templated ones out', () => {
    expect(
      manifestImages([
        [
          'containers:',
          '  - name: a',
          '    image: busybox:1.36@sha256:' + 'a'.repeat(64),
          '  - image: "ghcr.io/flui-cloud/core:${FLUI_API_IMAGE_TAG}"',
          '    image: grafana/grafana:13.0.1 # pinned',
        ].join('\n'),
      ]),
    ).toEqual([
      'busybox:1.36@sha256:' + 'a'.repeat(64),
      'grafana/grafana:13.0.1',
    ]);
  });
});
