import { runtimeView } from './application-views.util';

const runsOn = (pods: unknown[]) =>
  (
    runtimeView({
      deploymentName: 'web',
      replicas: { desired: pods.length, ready: 1 },
      pods,
    }) as { runsOn: string[] }
  ).runsOn;

describe('where the copies of an application run, as an agent reads it', () => {
  it('names the node when the caller may see it', () => {
    expect(
      runsOn([
        { node: 'w1', serverType: 'cpx22', region: 'fsn1', ready: true },
      ]),
    ).toEqual(['w1 · cpx22 · fsn1']);
  });

  it('says a copy waits for a node only when it has none', () => {
    expect(
      runsOn([{ node: null, serverType: null, region: null, ready: false }]),
    ).toEqual(['waiting for a node']);
  });

  it('says a copy runs when its node is kept from the caller, as on a trial', () => {
    expect(
      runsOn([
        { serverType: null, region: null, ready: true },
        { serverType: null, region: null, ready: false },
      ]),
    ).toEqual(['running', 'not ready']);
  });
});
