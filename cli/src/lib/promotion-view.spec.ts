jest.mock('chalk', () => {
  const same = (text: string) => text;
  const chalk: any = new Proxy(same, { get: () => chalk });
  return { __esModule: true, default: chalk };
});

import { previewLines, PromotionPreview, versionWords } from './promotion-view';

const digest = `sha256:${'a'.repeat(64)}`;
const preview = (over: Partial<PromotionPreview> = {}): PromotionPreview => ({
  possible: true,
  from: {
    id: 's',
    name: 'staging',
    version: { revisionNumber: 7, digest, commitSha: 'c'.repeat(40) },
  },
  to: { id: 'p', name: 'shop', version: null },
  refusals: [],
  confirmation: null,
  warnings: [],
  keeps: ['variables', 'volumes'],
  differences: {
    variablesOnlyOnSource: [],
    variablesOnlyHere: [],
    settings: [],
  },
  ...over,
});
const text = (p: PromotionPreview) => previewLines(p).join('\n');

describe('what a promotion shows in the terminal', () => {
  it('names the version by number, commit and image', () => {
    expect(versionWords(preview().from.version)).toBe(
      'version 7, commit ccccccc, image aaaaaaaaaaaa',
    );
    expect(versionWords(null)).toBe('nothing yet');
  });

  it('repeats every reason as the API gave it, and stops there', () => {
    const shown = text(
      preview({
        possible: false,
        refusals: [
          { code: 'A', message: 'Different port.' },
          { code: 'B', message: 'Different repository.' },
        ],
        warnings: ['not shown'],
      }),
    );
    expect(shown).toContain('- Different port.');
    expect(shown).toContain('- Different repository.');
    expect(shown).not.toMatch(/not shown|Only the image/);
  });

  it('says what stays and what stays different', () => {
    const shown = text(
      preview({
        differences: {
          variablesOnlyOnSource: ['FEATURE_X'],
          variablesOnlyHere: [],
          settings: ['number of copies'],
        },
        warnings: ['Careful.'],
      }),
    );
    expect(shown).toContain('shop keeps its own variables, volumes.');
    expect(shown).toContain('Variables only staging has: FEATURE_X');
    expect(shown).toContain('Also different: number of copies');
    expect(shown).not.toContain('Variables only shop has');
    expect(shown).toContain('Careful.');
  });
});
