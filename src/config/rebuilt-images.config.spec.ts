import { readFileSync } from 'fs';
import { join } from 'path';
import { repositoryOf } from '../common/utils/image-repository';
import { REBUILT_IMAGE_UPSTREAMS } from './rebuilt-images.config';

const ROOT = join(__dirname, '..', '..');

/** `image` and `context` of each matrix entry of the rebuild workflow. */
function publishedRebuilds(): Array<{ image: string; context: string }> {
  const workflow = readFileSync(
    join(ROOT, '.github/workflows/docker-publish-rebuilds.yml'),
    'utf8',
  );
  const out: Array<{ image: string; context: string }> = [];
  const entry = /- image: (\S+)\s+context: (\S+)/g;
  for (const m of workflow.matchAll(entry)) {
    out.push({ image: m[1], context: m[2] });
  }
  return out;
}

describe('REBUILT_IMAGE_UPSTREAMS', () => {
  const rebuilds = publishedRebuilds();

  it('names the upstream of every image the rebuild workflow publishes', () => {
    expect(rebuilds.length).toBeGreaterThan(0);
    for (const { image } of rebuilds) {
      expect(
        REBUILT_IMAGE_UPSTREAMS[`ghcr.io/flui-cloud/${image}`],
      ).toBeDefined();
    }
  });

  it('agrees with what each Dockerfile builds from', () => {
    for (const { image, context } of rebuilds) {
      const upstream = REBUILT_IMAGE_UPSTREAMS[`ghcr.io/flui-cloud/${image}`];
      if (image.startsWith('cnpg-pgbackrest-')) continue;
      const dockerfile = readFileSync(
        join(ROOT, context, 'Dockerfile'),
        'utf8',
      );
      const bases = [...dockerfile.matchAll(/^ARG [A-Z_]+_IMAGE=(\S+)/gm)].map(
        (m) => repositoryOf(m[1]),
      );
      const fromSource = dockerfile.includes(`github.com/${upstream}.git`);
      expect({
        image,
        matches: bases.includes(upstream) || fromSource,
      }).toEqual({
        image,
        matches: true,
      });
    }
  });

  it('takes the plugin’s images from the map that swaps them into its manifest', () => {
    expect(
      REBUILT_IMAGE_UPSTREAMS['ghcr.io/flui-cloud/cnpg-pgbackrest-controller'],
    ).toBe('dalibo/cnpg-pgbackrest-controller');
  });
});
