import {
  findTemplate,
  listFrameworkVersions,
  TEMPLATE_REGISTRY,
} from './template-registry';

describe('template registry', () => {
  it('offers Next.js with its database as an entry of its own', () => {
    expect(findTemplate('nextjs-postgres')?.repo).toBe(
      'flui-template-nextjs-16-postgres',
    );
    expect(findTemplate('nextjs')?.repo).toBe('flui-template-nextjs-16');
    expect(listFrameworkVersions('nextjs')).toEqual(['16']);
  });

  it.each([
    ['astro', '7', '5'],
    ['sveltekit', '3', '2'],
    ['spring-boot', '4', '3'],
  ])(
    'starts %s on major %s and keeps major %s on request, deprecated',
    (framework, current, previous) => {
      expect(findTemplate(framework)?.repo).toBe(
        `flui-template-${framework}-${current}`,
      );
      const old = findTemplate(framework, previous);
      expect(old?.repo).toBe(`flui-template-${framework}-${previous}`);
      expect(old?.isDeprecated).toBe(true);
      expect(old?.isDefault).toBe(false);
    },
  );

  it('names one repository per entry and one default per framework', () => {
    const repos = TEMPLATE_REGISTRY.map((t) => t.repo);
    expect(new Set(repos).size).toBe(repos.length);
    const frameworks = new Set(TEMPLATE_REGISTRY.map((t) => t.framework));
    for (const framework of frameworks) {
      const defaults = TEMPLATE_REGISTRY.filter(
        (t) => t.framework === framework && t.isDefault && !t.isDeprecated,
      );
      expect(defaults).toHaveLength(1);
    }
  });
});
