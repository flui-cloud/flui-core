import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { given, pipedTogether } from './credential-answers';
import { CredentialField } from './installation-providers';

let piped = '';
jest.mock('./prompts', () => ({}));
jest.mock('./stdin-value', () => ({ stdinValue: () => piped }));

const field = (
  key: string,
  over: Partial<CredentialField> = {},
): CredentialField => ({
  key,
  label: key,
  secret: false,
  required: true,
  ...over,
});
const fields = [
  field('configuration'),
  field('privateKey', { secret: true, format: 'pem' }),
];

describe('the fields given to a provider', () => {
  const folder = mkdtempSync(join(tmpdir(), 'flui-fields-'));
  const path = join(folder, 'key.pem');
  afterAll(() => rmSync(folder, { recursive: true, force: true }));

  it('come from the line and from files', () => {
    writeFileSync(path, 'first line\nsecond line\n');
    expect(
      given(
        { field: ['configuration=a=b'], file: [`privateKey=${path}`] },
        fields,
      ),
    ).toEqual({ configuration: 'a=b', privateKey: 'first line\nsecond line' });
  });

  it('are refused when secret on the line, unknown, or empty', () => {
    expect(() => given({ field: ['privateKey=x'] }, fields)).toThrow('secret');
    expect(() => given({ field: ['other=x'] }, fields)).toThrow(
      'configuration, privateKey',
    );
    writeFileSync(path, '\n');
    expect(() => given({ file: [`privateKey=${path}`] }, fields)).toThrow(
      'is empty',
    );
  });

  it('can be piped together', () => {
    piped = '{"configuration":{"region":"x"},"privateKey":"k"}';
    expect(pipedTogether(fields)).toEqual({
      configuration: '{"region":"x"}',
      privateKey: 'k',
    });
    piped = 'k';
    expect(() => pipedTogether(fields)).toThrow('JSON object');
    piped = '{"other":"k"}';
    expect(() => pipedTogether(fields)).toThrow('other is not a field');
  });
});
