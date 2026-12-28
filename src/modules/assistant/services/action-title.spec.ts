import { applicationOf, titleOf } from './action-title';

describe('what a person is asked to allow', () => {
  it('names the action and the application, never the tool or an id', () => {
    expect(titleOf('app_reconcile', 'shop', { id: 'a1' })).toBe(
      'Check shop against its settings and fix what it can',
    );
    expect(titleOf('app_scale', 'shop', { replicas: 3 })).toBe(
      'Scale shop to 3 copies',
    );
    expect(
      titleOf('app_variable_set', 'shop', { variables: { LOG_LEVEL: 'x' } }),
    ).toBe('Set LOG_LEVEL in shop');
    expect(titleOf('app_restart', undefined, { id: 'a1' })).toBe(
      'Restart an application',
    );
    expect(
      titleOf('migrate_app', 'shop', {}, { targetClusterId: 'north' }),
    ).toBe('Move shop to north');
    expect(titleOf('migrate_app', 'shop', {})).toBe(
      'Move shop to another cluster',
    );
    expect(titleOf('some_new_tool', 'shop', {})).toBe('some new tool shop');
  });

  it('knows which argument is the application', () => {
    const routes = ['POST /applications/:id/reconcile'];
    expect(applicationOf(routes, { id: 'a1' })).toBe('a1');
    expect(
      applicationOf(['PUT /variables/applications/:appId'], {
        applicationId: 'a2',
      }),
    ).toBe('a2');
    expect(applicationOf(['POST /app-migrations'], { srcAppId: 'a3' })).toBe(
      'a3',
    );
    expect(applicationOf(['POST /iam/access-requests'], { id: 'c1' })).toBe(
      undefined,
    );
  });
});
