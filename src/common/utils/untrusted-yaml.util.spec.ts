import { readUntrustedYaml, UntrustedYamlError } from './untrusted-yaml.util';

const refusal = (raw: string): string => {
  try {
    readUntrustedYaml(raw);
  } catch (error) {
    expect(error).toBeInstanceOf(UntrustedYamlError);
    return (error as Error).message;
  }
  throw new Error('it was read');
};

describe('readUntrustedYaml', () => {
  it('reads aliases and merges as before', () => {
    expect(
      readUntrustedYaml(
        'base: &b { cpu: 1, list: [a, b] }\nweb: { <<: *b, port: 80 }\napi: *b\n',
      ),
    ).toEqual({
      base: { cpu: 1, list: ['a', 'b'] },
      web: { cpu: 1, list: ['a', 'b'], port: 80 },
      api: { cpu: 1, list: ['a', 'b'] },
    });
  });

  it('says where it does not parse, never what is written there', () => {
    const message = refusal(
      'env:\n  - name: PASSWORD\n    value: hunter2-secret\n   bad: [\n',
    );
    expect(message).toMatch(/^it does not parse at line \d+, column \d+/);
    expect(message).not.toContain('hunter2');
  });

  it.each([
    ['*hunter2-secret', 'an alias'],
    ['a: !hunter2-secret b', 'a tag'],
    ['%YAML hunter2-secret\n---\na: 1', 'a directive'],
  ])('keeps the text out of the reason: %s', (raw) => {
    expect(refusal(raw)).not.toContain('hunter2');
  });

  it('refuses aliases that multiply, quickly', () => {
    const lines = ['a0: &a0 [x, x, x, x, x, x, x, x, x, x]'];
    for (let i = 1; i <= 12; i++) {
      const uses = Array.from({ length: 10 }, () => `*a${i - 1}`).join(', ');
      lines.push(`a${i}: &a${i} [${uses}]`);
    }
    const started = Date.now();
    expect(refusal(lines.join('\n'))).toMatch(/too many values/);
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('refuses one large map merged many times, quickly', () => {
    const keys = Array.from({ length: 20_000 }, (_, i) => `k${i}: 1`).join(
      ', ',
    );
    const uses = Array.from({ length: 50_000 }, () => '*m').join(', ');
    const started = Date.now();
    expect(refusal(`m: &m { ${keys} }\nn: { <<: [${uses}] }`)).toMatch(
      /too many values/,
    );
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it.each(['&a [*a]', '&a { b: { c: *a } }'])(
    'refuses a part that contains itself: %s',
    (raw) => {
      expect(refusal(raw)).toMatch(/contains itself/);
    },
  );

  it('refuses a file that is too long before reading it', () => {
    expect(refusal('a'.repeat(1_000_001))).toMatch(/longer than/);
  });
});
