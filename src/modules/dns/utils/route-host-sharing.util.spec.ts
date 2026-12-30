jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { mayShareHost, normalizeRoutePath } from './route-host-sharing.util';
import { AppEndpointService } from '../services/app-endpoint.service';

describe('several routes on one host', () => {
  it('normalises paths the way the gateway compiles them', () => {
    expect(normalizeRoutePath(undefined)).toBe('/');
    expect(normalizeRoutePath('api/')).toBe('/api');
    expect(normalizeRoutePath('/')).toBe('/');
  });

  it('shares a host inside one project, or between one owner’s loose apps', () => {
    expect(mayShareHost({ projectId: 'p' }, { projectId: 'p' })).toBe(true);
    expect(mayShareHost({ projectId: 'p' }, { projectId: 'q' })).toBe(false);
    expect(mayShareHost({ projectId: 'p' }, { userId: 'u' })).toBe(false);
    expect(mayShareHost({ userId: 'u' }, { userId: 'u' })).toBe(true);
    expect(mayShareHost({ userId: 'u' }, { userId: 'v' })).toBe(false);
  });

  const check = (siblings: any[], app: any, path: string) =>
    (AppEndpointService.prototype as any).assertHostShareable.call(
      null,
      siblings,
      app,
      'shop.example.com',
      path,
    );
  const web = {
    routePath: '/',
    application: { name: 'web', projectId: 'p' },
  };

  it('keeps a temporary instance off a host outside it, whichever came first', () => {
    const permanent = { projectId: 'p', stackInstanceId: null };
    const one = { projectId: 'p', stackInstanceId: 'i-1' };
    const other = { projectId: 'p', stackInstanceId: 'i-2' };
    expect(mayShareHost(permanent, one)).toBe(false);
    expect(mayShareHost(one, permanent)).toBe(false);
    expect(mayShareHost(one, other)).toBe(false);
    expect(mayShareHost(one, { ...one })).toBe(true);
    expect(mayShareHost(permanent, { projectId: 'p' })).toBe(true);
    expect(
      mayShareHost({ userId: 'u' }, { userId: 'u', stackInstanceId: 'i-1' }),
    ).toBe(false);
    expect(() => check([web], one, '/login')).toThrow('temporary instance');
  });

  it('adds a second path for the same project', () => {
    expect(() => check([web], { projectId: 'p' }, '/api')).not.toThrow();
  });

  it('refuses the same path, naming who has it', () => {
    expect(() => check([web], { projectId: 'p' }, '/')).toThrow(
      'already routes to web',
    );
  });

  it('refuses a host another project publishes', () => {
    expect(() => check([web], { projectId: 'q' }, '/api')).toThrow(
      'another project',
    );
  });
});
