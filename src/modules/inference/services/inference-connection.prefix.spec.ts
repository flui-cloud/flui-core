jest.mock('@kubernetes/client-node', () => ({}));

import { prefixOf } from './inference-connection.service';

describe('what applications write in front of a model', () => {
  it.each([
    ['OpenAI (prod)', 'openai-prod'],
    ['  Mistral ', 'mistral'],
    ['日本', 'models'],
    [`${'a'.repeat(39)} b`, 'a'.repeat(39)],
  ])('%s becomes %s', (label, prefix) => {
    expect(prefixOf(label)).toBe(prefix);
  });
});
