import {
  parseResourceOverrides,
  withResourceFlagsHint,
} from './resource-overrides';

describe('parseResourceOverrides', () => {
  it('maps the flags to the install request shape', () => {
    expect(
      parseResourceOverrides({
        'memory-limit': '1Gi',
        'memory-request': '256Mi',
        'cpu-request': '100m',
        'cpu-limit': '1',
      }),
    ).toEqual({
      memory: { request: '256Mi', limit: '1Gi' },
      cpu: { request: '100m', limit: '1' },
    });
  });

  it('sends only what was given', () => {
    expect(parseResourceOverrides({ 'memory-limit': '1Gi' })).toEqual({
      memory: { limit: '1Gi' },
    });
  });

  it('sends nothing without a flag, so the declared sizes apply', () => {
    expect(parseResourceOverrides({})).toBeUndefined();
  });

  it('refuses a size the API would refuse, naming the flag', () => {
    expect(() => parseResourceOverrides({ 'memory-limit': '1GB' })).toThrow(
      /--memory-limit "1GB"/,
    );
    expect(() => parseResourceOverrides({ 'cpu-request': '0.5c' })).toThrow(
      /--cpu-request "0.5c"/,
    );
  });
});

describe('request and limit together', () => {
  it('refuses a request above its limit, across units', () => {
    expect(() =>
      parseResourceOverrides({
        'memory-request': '2Gi',
        'memory-limit': '1024Mi',
      }),
    ).toThrow(/--memory-request 2Gi is more than --memory-limit 1024Mi/);
    expect(() =>
      parseResourceOverrides({ 'cpu-request': '1.5', 'cpu-limit': '500m' }),
    ).toThrow(/--cpu-request/);
  });

  it('accepts a request equal to its limit', () => {
    expect(
      parseResourceOverrides({
        'memory-request': '1Gi',
        'memory-limit': '1024Mi',
      }),
    ).toEqual({ memory: { request: '1Gi', limit: '1024Mi' } });
  });
});

describe('withResourceFlagsHint', () => {
  it('names the flags on a capacity refusal', () => {
    expect(
      withResourceFlagsHint(
        'Not enough capacity on the cluster to install PostgreSQL: it needs about 250m CPU and up to 2048Mi memory at peak.',
      ),
    ).toMatch(/--memory-limit 1Gi/);
  });

  it('leaves any other error as it was', () => {
    expect(withResourceFlagsHint('Cluster not found')).toBe(
      'Cluster not found',
    );
  });
});
