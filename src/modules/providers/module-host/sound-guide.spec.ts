import { ConnectionGuide } from './contract.generated';
import { soundGuide } from './sound-guide';

const guide = (over: Partial<ConnectionGuide> = {}): ConnectionGuide => ({
  steps: [
    {
      title: 't',
      why: 'w',
      do: [{ text: 'Press', link: { label: 'Open', url: 'https://a.b' } }],
    },
  ],
  ...over,
});
const command = (run: string, find = 'x') => ({
  does: 'd',
  run,
  prints: 'p',
  finds: { token: find },
});

describe('a guide that came with a module', () => {
  it('is shown when nothing in it can mislead', () => {
    expect(soundGuide(guide())).toBe(true);
    expect(soundGuide(guide({ command: command('one\ntwo') }))).toBe(true);
  });

  it.each<[string, unknown]>([
    ['no steps', { steps: null }],
    [
      'a link to something else',
      {
        steps: [
          {
            title: 't',
            why: 'w',
            do: [{ text: 'x', link: { label: 'l', url: 'javascript:1' } }],
          },
        ],
      },
    ],
    ['a terminal code in its command', { command: command('ls \u001b[2K') }],
    ['text turned around', { needs: 'a\u202eb' }],
    [
      'a pattern browsers do not read',
      { checks: { token: { pattern: '(?i)^a' } } },
    ],
    ['a pattern without end', { command: command('ls', 'a'.repeat(301)) }],
    [
      'an empty drawing',
      {
        steps: [
          { title: 't', why: 'w', do: [], shows: { where: 'x', rows: [] } },
        ],
      },
    ],
  ])('is left out with %s', (_, over) => {
    expect(soundGuide(guide(over as Partial<ConnectionGuide>))).toBe(false);
  });
});
