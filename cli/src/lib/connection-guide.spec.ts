import {
  ConnectionGuide,
  commandLines,
  doubtAbout,
  fieldsOf,
  foundIn,
  stepLines,
  stepsLeft,
} from './connection-guide';
import { CredentialField } from './installation-providers';

jest.mock('chalk', () => {
  const same = (text: string) => text;
  return {
    __esModule: true,
    default: { bold: same, dim: same, cyan: same, green: same },
  };
});

const guide: ConnectionGuide = {
  steps: [
    {
      title: 'Create the application',
      why: 'It signs in for Flui.',
      do: [
        { text: 'Press **New**.', link: { label: 'Open', url: 'https://a.b' } },
      ],
      shows: {
        where: 'Applications',
        rows: [
          { name: 'ID', value: '7c1e', mark: 'copy' },
          { name: 'Object ID', mark: 'not' },
        ],
      },
      fields: ['client'],
    },
    { title: 'Give it permission', why: 'w', do: [] },
    { title: 'Choose', why: 'w', do: [], fields: ['group'], optional: true },
  ],
  command: {
    does: 'It does it all.',
    run: 'make it',
    finds: { client: '"id":\\s*"([^"]+)"', key: 'key: (\\S+)' },
  },
};

describe('a value typed by a person', () => {
  const check = {
    pattern: '^[0-9]{4}$',
    example: '1234',
    mistakes: [{ pattern: '^x', says: 'This is the other one.' }],
  };

  it.each([
    ['1234', check, undefined],
    ['x1', check, 'This is the other one.'],
    ['12', check, 'It should look like 1234'],
    ['12', { pattern: check.pattern }, 'does not look right'],
    ['anything', { mistakes: check.mistakes }, undefined],
    ['anything', undefined, undefined],
  ])('%s is judged by its check', (value, by, doubt) => {
    if (doubt) expect(doubtAbout(value, by)).toContain(doubt);
    else expect(doubtAbout(value, by)).toBeUndefined();
  });
});

describe('the guide in a terminal', () => {
  it('shows what to press, where, and what to copy', () => {
    const text = stepLines(guide.steps[0], 1, 3).join('\n');
    expect(text).toContain('Step 1 of 3');
    expect(text).toContain('https://a.b');
    expect(text).not.toContain('**');
    expect(text).toMatch(/→\S* ID +7c1e/);
    expect(text).toContain('Object ID  not this one');
  });

  it('prints a text to paste on a line of its own', () => {
    const step = {
      ...guide.steps[0],
      do: [{ text: 'Put this there:', paste: '{"only":"backups"}' }],
    };
    expect(stepLines(step, 1, 1)).toContain('{"only":"backups"}');
  });

  it('prints the command as it must be pasted', () => {
    expect(commandLines(guide.command!)).toContain('make it');
  });

  it('takes the values out of what the command printed', () => {
    expect(foundIn('{ "id": "7c1e" }\nkey: s3', guide.command!)).toEqual({
      client: '7c1e',
      key: 's3',
    });
    expect(foundIn('nothing', guide.command!)).toEqual({});
  });

  it('finds them again where the terminal broke the lines', () => {
    const command = {
      ...guide.command!,
      finds: { id: '"id":"([0-9a-f]{8})"', key: '(\\{"key"[^{}]*\\})' },
    };
    const printed = '{"id":"7c1e\n0f52"}\n{"key":"ab\ncd"}';
    expect(foundIn(printed, command)).toEqual({
      id: '7c1e0f52',
      key: '{"key":"abcd"}',
    });
  });

  it('goes on with the steps that still have something to ask', () => {
    const titles = (values: Record<string, string>, commanded = false) =>
      stepsLeft(guide, values, commanded).map((step) => step.title);
    expect(titles({})).toHaveLength(3);
    expect(titles({ client: '7c1e' }, true)).toEqual(['Choose']);
    expect(titles({ client: '7c1e' })).toEqual([
      'Give it permission',
      'Choose',
    ]);
    const fields = ['client', 'group'].map((key) => ({
      key,
    })) as CredentialField[];
    expect(fieldsOf(guide.steps[0], fields, {})).toEqual([{ key: 'client' }]);
    expect(fieldsOf(guide.steps[0], fields, { client: 'x' })).toEqual([]);
  });
});
