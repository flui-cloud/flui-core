import { parseStackManifest, writeStackManifest } from './stack-manifest.core';
import { fullNameOfClone } from './stack-manifest.core';

const FILE = `kind: Stack
apiVersion: flui.cloud/v1beta1
metadata:
  name: Shop
components:
  - name: api
    repository:
      url: https://github.com/acme/api
      path: flui.yaml
      branch: main
    variables:
      - STRIPE_KEY
  - name: api-db
    partOf:
      component: api
      service: db
  - name: search
    catalog:
      slug: meilisearch
      version: '1.20'
sharedDependencies:
  - name: mail
    application: company-mail
`;

const refusal = (raw: string): string[] => {
  try {
    parseStackManifest(raw);
    return [];
  } catch (error) {
    return error.getResponse().errors;
  }
};
const withLine = (line: string, more: string) => FILE.replace(line, more);

describe('a stack file', () => {
  it('is written back as it was read', () => {
    expect(writeStackManifest(parseStackManifest(FILE))).toBe(FILE);
  });

  it.each([
    ['what is not YAML', 'a: b: c', /^it is not valid YAML/],
    ['another kind', 'kind: Application', /^it must say kind: Stack, not App/],
    ['nothing', '', /^it must start with kind: Stack/],
  ])('refuses %s', (_what, raw, why) => {
    expect(refusal(raw)).toEqual([expect.stringMatching(why)]);
  });

  it('says that instances do nothing yet instead of taking them in silence', () => {
    expect(refusal(`${FILE}instances:\n  lifetime: 3d\n`)).toEqual([
      'instances is not part of a stack file yet: nothing would apply it. Remove it',
    ]);
  });

  it('says in words what is wrong, all at once', () => {
    expect(
      refusal(
        withLine("version: '1.20'", 'version: 1.20\n      price: 3').replace(
          '    partOf:\n      component: api\n      service: db\n',
          '',
        ),
      ),
    ).toEqual([
      '/components/1: say where it comes from with one of repository, catalog and partOf. A partOf takes no exposure and no variables',
      '/components/2/catalog: price is not known here',
      '/components/2/catalog/version: put the value in quotes',
    ]);
  });

  it('refuses a value next to the name of a variable, without repeating it', () => {
    const [problem] = refusal(withLine('- STRIPE_KEY', '- STRIPE_KEY=sk_live'));
    expect(problem).toMatch(/^\/components\/0\/variables\/0/);
    expect(problem).not.toContain('sk_live');
  });

  it('refuses a name or an application used twice', () => {
    expect(
      refusal(
        withLine(
          'sharedDependencies:\n  - name: mail',
          '  - name: again\n    repository:\n      url: https://github.com/Acme/api\n      branch: main\nsharedDependencies:\n  - name: api',
        ),
      ),
    ).toEqual([
      '"again" and "api" are the same application',
      'the name "api" is used twice',
    ]);
  });

  it('reads the repository out of a clone address without what it carries', () => {
    expect(
      fullNameOfClone('https://x-token:ghs_abc@github.com/acme/api.git'),
    ).toBe('acme/api');
    expect(fullNameOfClone('https://gitlab.com/acme/api.git')).toBeNull();
  });
});

describe('a stack file somebody made to do harm, or by mistake', () => {
  const HEAD = `kind: Stack
apiVersion: flui.cloud/v1beta1
metadata:
  name: Shop
`;
  const catalog = (n: number) =>
    `  - name: a${n}\n    catalog:\n      slug: a\n`;

  it('is refused when it repeats a part instead of writing it', () => {
    const list = (name: string, of: string) =>
      `${name}: &${name} [${Array(9).fill(`*${of}`).join(', ')}]\n`;
    const bomb = `${HEAD}a: &a [x, x]\n${list('b', 'a')}${list('c', 'b')}${list('d', 'c')}components: *d\n`;
    expect(refusal(bomb)).toEqual([
      'write every part in full: aliases (& and *) are not read here',
    ]);
  });

  it('does not merge maps into each other', () => {
    const keys = Array.from({ length: 50 }, (_, i) => `  k${i}: 1`).join('\n');
    expect(refusal(`${HEAD}x: &x\n${keys}\ncomponents:\n  - <<: *x\n`)).toEqual(
      ['write every part in full: aliases (& and *) are not read here'],
    );
  });

  it.each([
    [
      'components',
      `components:\n${Array.from({ length: 101 }, (_, i) => catalog(i)).join('')}`,
      'components: 101 is more than the 100 a file may have',
    ],
    [
      'variables',
      `components:\n${catalog(1)}    variables:\n${Array.from({ length: 101 }, (_, i) => `      - V${i}`).join('\n')}\n`,
      '/components/0/variables: 101 is more than the 100 a file may have',
    ],
    [
      'parts',
      `components: []\nx: [${Array(20_000).fill('1').join(',')}]\n`,
      'it has too many parts to be a stack',
    ],
    [
      'letters',
      `components: []\n# ${'x'.repeat(200_001)}\n`,
      'it is longer than 200000 characters',
    ],
  ])(
    'is refused by its number of %s before it is looked at',
    (_what, more, why) => {
      expect(refusal(HEAD + more)).toEqual([why]);
    },
  );

  it('names a few problems, in short, and counts the rest', () => {
    const many = Array.from(
      { length: 40 },
      (_, i) => `k${i}${'x'.repeat(300)}: 1`,
    ).join('\n');
    const problems = refusal(`${HEAD}${many}\n`);
    expect(problems).toHaveLength(11);
    expect(problems[10]).toMatch(/^and \d+ more$/);
    expect(Math.max(...problems.map((p) => p.length))).toBeLessThan(210);
  });

  it.each([
    ['a line next to the mistake', 'password: hunter2\n  bad: [\n'],
    ['a value taken for an alias', 'password: *hunter2\n'],
    ['a value taken for a tag', 'password: !hunter2 x\n'],
    ['a value taken for a tag of another file', 'password: !hunter2!a x\n'],
    ['a kind', 'kind: hunter2hunter2hunter2hunter2hunter2hunter2\n'],
  ])('says where it is wrong and never repeats %s', (_what, raw) => {
    let said = '';
    try {
      parseStackManifest(raw);
    } catch (error) {
      said = JSON.stringify([error.message, error.getResponse()]);
    }
    expect(said).toContain('This stack file cannot be used');
    expect(said).not.toContain('hunter2');
    if (!raw.startsWith('kind')) expect(said).toMatch(/line \d+, column \d+/);
  });
});
