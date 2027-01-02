import { NO_MODELS_GIVEN } from '../../model-access/model-access.core';
import { McpApiError } from '../services/mcp-api.client';
import { McpToolContext } from './mcp-tool.util';
import { MODEL_ACCESS_TOOLS } from './model-access.tools';

const PATH = '/applications/a1/model-access';
const missing = (path: string) =>
  new McpApiError(404, 'Not found', 'GET', path);

function reading(answers: Record<string, unknown>) {
  const get = jest.fn(async (path: string) => {
    const answer = path in answers ? answers[path] : missing(path);
    if (answer instanceof Error) throw answer;
    return answer;
  });
  const tool = MODEL_ACCESS_TOOLS.find((t) => t.name === 'app_models_get');
  return (args: Record<string, unknown>) =>
    tool.run(args, { api: { get } } as unknown as McpToolContext);
}

describe('app_models_get', () => {
  it('reads what the application was given and what it used', async () => {
    const read = reading({
      [PATH]: { models: ['p/large'], state: 'ready' },
      [`${PATH}/usage?days=7`]: [{ model: 'p/large', requests: 3 }],
    });
    await expect(read({ id: 'a1', days: 7 })).resolves.toEqual({
      models: ['p/large'],
      state: 'ready',
      usage: [{ model: 'p/large', requests: 3 }],
    });
  });

  it('says that an application has no models', async () => {
    const read = reading({
      [PATH]: new McpApiError(404, 'x', 'GET', PATH, NO_MODELS_GIVEN),
    });
    await expect(read({ id: 'a1' })).resolves.toMatchObject({ models: [] });
  });

  it('does not say it of an application that does not exist', async () => {
    await expect(reading({})({ id: 'a1' })).rejects.toBeInstanceOf(McpApiError);
  });

  it('keeps the models when the count cannot be read', async () => {
    const read = reading({
      [PATH]: { models: ['p/large'] },
      [`${PATH}/usage?days=30`]: new McpApiError(502, 'x', 'GET', PATH),
    });
    await expect(read({ id: 'a1' })).resolves.toMatchObject({
      models: ['p/large'],
      usage: expect.stringContaining('not known'),
    });
  });
});
