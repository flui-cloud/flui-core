jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { SignInRuleScheduler } from './sign-in-rule.scheduler';

const IDENTITY = ['X-Auth-User', 'X-Auth-Email', 'X-Auth-App'];

const rule = (name: string, forwardAuth?: Record<string, unknown>) => ({
  metadata: { name, namespace: 'user-a', resourceVersion: `rv-${name}` },
  spec: forwardAuth ? { forwardAuth } : { rateLimit: { average: 2 } },
});

const signIn = (name: string, authResponseHeaders?: string[]) =>
  rule(name, { address: 'http://check.test', authResponseHeaders });

function make(rules: Record<string, unknown[] | Error>) {
  const clusters = {
    find: jest.fn(async () =>
      Object.keys(rules).map((id) => ({
        id,
        name: id,
        kubeconfigEncrypted: id,
      })),
    ),
  };
  const kubernetes = {
    patchKubeconfigServer: (kubeconfig: string) => kubeconfig,
    listResourcesByLabelEverywhere: jest.fn(async (kubeconfig: string) => {
      const answer = rules[kubeconfig];
      if (answer instanceof Error) throw answer;
      return answer;
    }),
    mergePatchObject: jest.fn(
      async (_kubeconfig: string, _patch: Record<string, unknown>) => undefined,
    ),
  };
  const scheduler = new SignInRuleScheduler(
    clusters as never,
    kubernetes as never,
    { decrypt: (value: string) => value } as never,
  );
  return { scheduler, clusters, kubernetes };
}

describe('SignInRuleScheduler', () => {
  it('adds Authorization to a rule published before it was there, and touches nothing else', async () => {
    const { scheduler, kubernetes } = make({
      c1: [signIn('old', [...IDENTITY, 'X-Custom'])],
    });
    await scheduler.tick();
    expect(kubernetes.mergePatchObject.mock.calls).toEqual([
      [
        'c1',
        {
          apiVersion: 'traefik.io/v1alpha1',
          kind: 'Middleware',
          metadata: {
            name: 'old',
            namespace: 'user-a',
            resourceVersion: 'rv-old',
          },
          spec: {
            forwardAuth: {
              authResponseHeaders: [...IDENTITY, 'X-Custom', 'Authorization'],
            },
          },
        },
      ],
    ]);
  });

  it('writes nothing when every rule is right or is not a sign-in', async () => {
    const { scheduler, kubernetes } = make({
      c1: [
        signIn('new', [...IDENTITY, 'Authorization']),
        signIn('lower', ['authorization']),
        rule('ratelimit'),
      ],
    });
    await scheduler.tick();
    expect(kubernetes.mergePatchObject).not.toHaveBeenCalled();
  });

  it('asks only for the rules Flui labelled, on clusters that are ready', async () => {
    const { scheduler, clusters, kubernetes } = make({ c1: [] });
    await scheduler.tick();
    expect(clusters.find).toHaveBeenCalledWith(
      expect.objectContaining({ where: { status: 'ready' } }),
    );
    expect(kubernetes.listResourcesByLabelEverywhere).toHaveBeenCalledWith(
      'c1',
      'Middleware',
      'flui-resource-type in (gateway-middleware,internal-forwardauth)',
    );
  });

  it('goes on past a cluster that does not answer and a rule that changed meanwhile', async () => {
    const { scheduler, kubernetes } = make({
      gone: new Error('unreachable'),
      c2: [signIn('raced', IDENTITY), signIn('next', IDENTITY)],
    });
    kubernetes.mergePatchObject.mockRejectedValueOnce(
      Object.assign(new Error('conflict'), { code: 409 }),
    );
    await expect(scheduler.tick()).resolves.toBeUndefined();
    expect(
      kubernetes.mergePatchObject.mock.calls.map(
        ([, patch]) => (patch.metadata as { name: string }).name,
      ),
    ).toEqual(['raced', 'next']);
  });

  it('looks again after a run that found nothing', async () => {
    const answers: Record<string, unknown[]> = { c1: [] };
    const { scheduler, kubernetes } = make(answers);
    await scheduler.tick();
    answers.c1 = [signIn('old', IDENTITY)];
    await scheduler.tick();
    expect(kubernetes.mergePatchObject).toHaveBeenCalledTimes(1);
  });
});
