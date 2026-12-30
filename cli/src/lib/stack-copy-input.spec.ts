jest.mock('chalk', () => ({ __esModule: true, default: {} }));

import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { answersOf, endOf, hoursOf, versionOf } from './stack-copy-input';

describe('versionOf', () => {
  it.each([
    ['api=branch:feature/a=b:c', 'api', 'branch', 'feature/a=b:c'],
    ['api=commit:4f1c2e9', 'api', 'commit', '4f1c2e9'],
    ['web app=pr:#42', 'web app', 'pull_request', '42'],
    ['api=tag:v1.4.0', 'api', 'tag', 'v1.4.0'],
    ['api=image:sha256:abc', 'api', 'artifact', 'sha256:abc'],
  ])('reads %s', (flag, component, from, ref) => {
    expect(versionOf(flag)).toEqual({ component, from, ref });
  });

  it.each(['api', 'api=main', 'api=git:main', 'api=branch:', '=branch:main'])(
    'refuses %s and says how it is written',
    (flag) => {
      expect(() => versionOf(flag)).toThrow(
        'The kinds are branch, commit, pr, tag, image',
      );
    },
  );
});

describe('answersOf', () => {
  const file = join(fs.mkdtempSync(join(tmpdir(), 'values-')), 'values.yaml');
  afterAll(() => fs.rmSync(join(file, '..'), { recursive: true }));

  it('takes values from a file or the environment, and what may stay or go', () => {
    fs.writeFileSync(file, "api:\n  PORT: '8080'\n");
    expect(
      answersOf(
        {
          values: file,
          'value-from-env': ['api.STRIPE_KEY=CI_KEY'],
          'same-as-original': ['web.PARTNER_URL'],
          'leave-empty': ['web.SENTRY_DSN'],
        },
        { CI_KEY: 'sk' },
      ),
    ).toEqual([
      { component: 'api', name: 'PORT', use: 'value', value: '8080' },
      { component: 'api', name: 'STRIPE_KEY', use: 'value', value: 'sk' },
      { component: 'web', name: 'PARTNER_URL', use: 'source' },
      { component: 'web', name: 'SENTRY_DSN', use: 'nothing' },
    ]);
  });

  it('never repeats a value typed where a name goes', () => {
    const typed = (flag: string) => () =>
      answersOf({ 'value-from-env': [flag] }, {});
    for (const flag of ['api.KEY=sk-live-123', 'sk-live-123']) {
      expect(typed(flag)).toThrow('not a value');
      expect(typed(flag)).not.toThrow('sk-live-123');
    }
    expect(typed('api.KEY=CI_KEY')).toThrow('The environment has no CI_KEY');
  });

  it('wants a component and a variable', () => {
    expect(() => answersOf({ 'leave-empty': ['SENTRY_DSN'] })).toThrow(
      '--leave-empty takes a component and a variable',
    );
  });
});

describe('how long', () => {
  const from = new Date('2027-01-01T00:00:00Z');

  it('counts hours and days from a moment, or takes the moment', () => {
    expect(endOf({ for: '12h' }, from)).toBe('2027-01-01T12:00:00.000Z');
    expect(endOf({ for: '3d' }, from)).toBe('2027-01-04T00:00:00.000Z');
    expect(endOf({ until: '2027-01-02T10:00:00Z' }, from)).toBe(
      '2027-01-02T10:00:00.000Z',
    );
    expect(endOf({}, from)).toBeUndefined();
  });

  it.each(['3', '0h', '1w', '-2h'])('refuses %s', (text) => {
    expect(() => hoursOf(text, '--for')).toThrow('--for takes hours or days');
  });

  it('refuses a moment it cannot read', () => {
    expect(() => endOf({ until: 'tomorrow' }, from)).toThrow('--until takes');
  });
});
