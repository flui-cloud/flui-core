import {
  MESSAGE_MAX,
  TOLD,
  chatEventSaid,
  chatsSaid,
  plansMayChat,
} from './workspace-chat.core';

const ID = '7751f9a9-b686-4adf-a01a-ac31af6f9d66';
const said = (event: object) => chatEventSaid(JSON.stringify(event));

describe('What a conversation says', () => {
  it('is written again from what is known, whatever came', () => {
    expect(
      said({
        type: 'step',
        id: 's',
        n: 3,
        kind: '<b>',
        title: 'x'.repeat(9_000),
        state: 'gone',
        html: '<script>',
      }),
    ).toEqual({
      type: 'step',
      id: 's',
      n: 3,
      kind: 'tool',
      title: 'x'.repeat(400),
      state: 'running',
    });
  });

  it.each([
    'not json',
    'null',
    '[]',
    '{"type":"constructor"}',
    '{"type":"__proto__"}',
    '{"type":7}',
  ])('leaves out %s', (line) => {
    expect(chatEventSaid(line)).toBeNull();
  });

  it('takes a choice it does not know for a no', () => {
    expect(
      said({ type: 'ask', id: 'a', choices: [{ id: 'x', kind: 'root' }, 7] }),
    ).toMatchObject({ choices: [{ id: 'x', label: '', kind: 'deny' }] });
  });

  it('keeps the conversations of known agents only', () => {
    const list = [
      {
        id: ID,
        agent: 'pi',
        state: 'asking',
        seen: false,
        failed: true,
        updatedAt: '2026-12-29T01:00:00Z',
      },
      { id: ID, agent: 'bash', state: 'idle' },
      { id: '../../x', agent: 'pi' },
    ];
    expect(chatsSaid(JSON.stringify(list))).toEqual([
      {
        id: ID,
        agent: 'pi',
        title: null,
        folder: '/work',
        state: 'asking',
        seen: false,
        failed: true,
        stopped: false,
        at: '2026-12-29T01:00:00.000Z',
      },
    ]);
  });
});

describe('When a conversation last moved', () => {
  it('is a date, whatever was written there', () => {
    for (const updatedAt of ['yesterday', '', 7, undefined]) {
      const [chat] = chatsSaid(
        JSON.stringify([{ id: ID, agent: 'pi', updatedAt }]),
      );
      expect(chat.at).toBe('1970-01-01T00:00:00.000Z');
    }
  });
});

describe('What a page tells a conversation', () => {
  it('is a message, an answer or a stop, and nothing else goes along', () => {
    expect(
      TOLD.say({ id: ID, text: 'hi', do: 'bye', flags: ['plans'] }),
    ).toEqual({ do: 'say', id: ID, text: 'hi' });
    expect(
      TOLD.answer({ id: 'a', choice: 'allow', answers: { q: ['A', 7] } }),
    ).toEqual({
      do: 'answer',
      id: 'a',
      choice: 'allow',
      answers: { q: ['A'] },
    });
  });

  it.each([
    null,
    'hi',
    { id: 'x', text: 'hi' },
    { id: ID, text: '  ' },
    { id: ID, text: 'x'.repeat(MESSAGE_MAX + 1) },
    { id: ID, text: { a: 1 } },
  ])('is not %p', (message) => {
    expect(TOLD.say(message)).toBeNull();
  });
});

describe('Whether a Claude plan may talk in a conversation', () => {
  it.each([
    [undefined, false],
    ['', false],
    ['false', false],
    ['1', false],
    [' True ', true],
  ])('%p: %p', (value, may) => {
    expect(plansMayChat({ WORKSPACE_CLAUDE_PLAN_CHAT: value })).toBe(may);
  });
});
