import { AgentResult } from '../interfaces/agent';
import { afterTurn, fitted, forModel, titleFrom } from './conversation.core';

const step = (id: string, result?: unknown) => ({
  toolCallId: id,
  name: 'logs',
  ok: true,
  result,
});

describe('a kept chat', () => {
  it('never gives the model what is only drawn on the screen', () => {
    expect(
      forModel([
        {
          role: 'assistant',
          content: 'Here',
          steps: [step('a', 'secret log')],
        },
      ]),
    ).toEqual([{ role: 'assistant', content: 'Here' }]);
  });

  it('keeps the steps of each answer next to it, turn after turn', () => {
    const first = afterTurn({ messages: [{ role: 'user', content: 'one' }] }, {
      type: 'message',
      steps: [step('a')],
      messages: [
        { role: 'user', content: 'one' },
        { role: 'assistant', content: 'first' },
      ],
    } as AgentResult);
    const second = afterTurn(
      { messages: [...first.messages, { role: 'user', content: 'two' }] },
      {
        type: 'message',
        steps: [step('b')],
        messages: [
          ...forModel(first.messages),
          { role: 'user', content: 'two' },
          { role: 'assistant', content: 'second' },
        ],
      } as AgentResult,
    );
    expect(second.messages.map((m) => m.steps?.[0].toolCallId)).toEqual([
      undefined,
      'a',
      undefined,
      'b',
    ]);
  });

  it('remembers what waits for the person without showing it as said', () => {
    const before = { messages: [{ role: 'user', content: 'restart it' }] };
    const after = afterTurn(before, {
      type: 'pending_action',
      steps: [],
      pending: [{ toolCallId: 'c' }],
      messages: [{ role: 'user', content: 'restart it' }],
    } as unknown as AgentResult);
    expect(after.messages).toEqual(before.messages);
    expect(after.pending?.actions).toHaveLength(1);
  });

  it('gives up the oldest tool outputs first, and no words', () => {
    const big = 'x'.repeat(1000);
    const state = {
      messages: [
        { role: 'assistant', content: 'old', steps: [step('a', big)] },
        { role: 'assistant', content: 'new', steps: [step('b', big)] },
      ],
    };
    const { messages } = fitted(state, 1500);
    expect(messages[0].steps?.[0].result).toBeUndefined();
    expect(messages[1].steps?.[0].result).toBe(big);
    expect(messages.map((m) => m.content)).toEqual(['old', 'new']);
    expect(state.messages[0].steps[0].result).toBe(big);
  });

  it('names itself after the first question', () => {
    expect(titleFrom('  Why is\n shop slow? ')).toBe('Why is shop slow?');
    expect(titleFrom('a'.repeat(200))).toHaveLength(60);
    expect(titleFrom('  ')).toBe('New chat');
  });
});
