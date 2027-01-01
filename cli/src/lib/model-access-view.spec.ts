import type { ModelAccess, ModelConnection } from './model-access-client';
import {
  accessLines,
  connectionNamed,
  limitsText,
  monthText,
  sourceTitle,
  useLines,
} from './model-access-view';

const access: ModelAccess = {
  applicationId: 'a',
  applicationName: 'shop',
  models: ['mistral/large'],
  tokensPerMonth: 2_000_000,
  requestsPerMinute: null,
  variables: { address: 'URL', key: 'KEY' },
  state: 'ready',
  reason: null,
};
const connection = (over: Partial<ModelConnection>): ModelConnection => ({
  id: 'id-1',
  label: 'Mistral',
  prefix: 'mistral',
  country: null,
  models: [],
  ownerUserId: null,
  ...over,
});

describe('what the terminal says about models', () => {
  it('says the limits, or that there is none', () => {
    expect(limitsText(access)).toBe('up to 2,000,000 tokens a month');
    expect(limitsText({ ...access, tokensPerMonth: null })).toBe('no limit');
  });

  it('says what was used this month and when it starts again', () => {
    const month = {
      usedThisMonth: 1_240_000,
      monthEndsAt: '2027-02-01T00:00:00Z',
    };
    expect(monthText({ ...access, ...month })).toBe(
      '1,240,000 tokens this month, starts again on 1 February',
    );
    expect(
      monthText({ ...access, ...month, usedThisMonth: 2_000_000 }),
    ).toContain('at its limit');
    expect(monthText(access)).toBeNull();
  });

  it('names only the variables that are written', () => {
    expect(accessLines(access)).toContain('The application reads URL, KEY.');
  });

  it('says where to write them by hand', () => {
    expect(accessLines({ ...access, setIn: 'Settings, Models' })).toContain(
      'Write its address and key in the application: Settings, Models.',
    );
  });

  it('says where a question goes', () => {
    const source = {
      kind: 'provider' as const,
      label: 'Mistral',
      country: null,
      applicationId: null,
      models: [],
      problem: null,
    };
    expect(sourceTitle(source)).toContain('country not declared');
    expect(sourceTitle({ ...source, country: 'FR' })).toContain(
      'answers from FR, as declared',
    );
    expect(sourceTitle({ ...source, kind: 'application' })).toContain(
      'runs on this cluster',
    );
  });

  it('counts what was used', () => {
    expect(
      useLines([
        {
          model: 'mistral/large',
          requests: 3,
          failed: 1,
          promptTokens: 1000,
          completionTokens: 234,
        },
      ]),
    ).toEqual(['mistral/large  3 requests, 1,234 tokens, 1 refused or failed']);
  });

  it('finds a connection by any of its names, and never a personal one', () => {
    expect(connectionNamed([connection({})], 'MISTRAL').id).toBe('id-1');
    expect(() =>
      connectionNamed([connection({ ownerUserId: 'u' })], 'mistral'),
    ).toThrow('No model connection');
    expect(() =>
      connectionNamed(
        [connection({}), connection({ id: 'id-2', prefix: 'mistral-9f' })],
        'Mistral',
      ),
    ).toThrow('mistral, mistral-9f');
  });
});
