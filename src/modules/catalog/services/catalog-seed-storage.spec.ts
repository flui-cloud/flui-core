import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'js-yaml';

interface Layer {
  name?: string;
  persistence?: { scope?: string };
}

const FOLDER = join(__dirname, '../seed');
const SEEDS = readdirSync(FOLDER).filter((one) => one.endsWith('.flui.yaml'));

const keepingData = SEEDS.flatMap((file) => {
  const { spec } = load(readFileSync(join(FOLDER, file), 'utf8')) as {
    spec: Layer & { components?: Layer[] };
  };
  return [spec, ...(spec.components ?? [])]
    .filter((one) => one.persistence)
    .map((one) => ({
      where: `${file} ${one.name ?? ''}`.trim(),
      scope: one.persistence?.scope,
    }));
});

describe('where the applications of the catalog keep their data', () => {
  it('finds some that do', () => {
    expect(keepingData.length).toBeGreaterThan(20);
  });

  it('is the disk of their server, never the shared volume', () => {
    expect(keepingData.filter((one) => one.scope !== 'dedicated')).toEqual([]);
  });
});
