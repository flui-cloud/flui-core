import { execFileSync } from 'node:child_process';
import {
  CLUSTER_DNS_AGAIN_SCRIPT,
  OTHER_SERVERS_SCRIPT,
  RescueLook,
  parseLook,
  parseOthers,
  readWhole,
  rescuePlan,
  throughTheCluster,
} from './name-servers-rescue.scripts';
import { changeScript } from './name-servers.scripts';

const list = (...all: [string, boolean][]) =>
  all.map(([address, answers]) => ({ address, answers }));

const look = (over: Partial<RescueLook>): RescueLook => ({
  now: list(['10.0.0.53', false]),
  earlier: list(['1.1.1.1', true]),
  standard: list(['9.9.9.10', true], ['1.1.1.1', true]),
  cluster: false,
  ...over,
});

describe('putting name servers back without the API', () => {
  it('takes the ones from before the last change', () => {
    expect(
      rescuePlan(
        look({ earlier: list(['10.0.0.1', false], ['1.1.1.1', true]) }),
      ),
    ).toEqual({
      kind: 'change',
      why: 'earlier',
      choice: { source: 'addresses', servers: ['10.0.0.1', '1.1.1.1'] },
    });
    expect(
      rescuePlan(look({ earlier: list(['provider', true]) })),
    ).toMatchObject({ choice: { source: 'provider' } });
  });

  it.each([
    ['there is no earlier choice', []],
    ['the earlier ones do not answer either', list(['10.0.0.1', false])],
  ])('takes the standard ones when %s', (_, earlier) => {
    expect(rescuePlan(look({ earlier }))).toMatchObject({
      why: 'standard',
      choice: { servers: ['9.9.9.10', '1.1.1.1'] },
    });
  });

  it('changes nothing when names are found, or nobody answers at all', () => {
    const now = list(['10.0.0.53', true]);
    expect(rescuePlan(look({ now, cluster: true }))).toEqual({ kind: 'fine' });
    expect(rescuePlan(look({ now }))).toEqual({ kind: 'restart' });
    expect(
      rescuePlan(look({ earlier: [], standard: list(['9.9.9.10', false]) })),
    ).toEqual({ kind: 'nobody' });
  });

  it('does not act on a look that did not end', () => {
    expect(parseLook('NOW 10.0.0.53 no\n')).toBeNull();
  });

  it('reads the other servers of the cluster', () => {
    expect(parseOthers('SERVER w-1 ready\nSERVER w-2 away\nANSWERS\n')).toEqual(
      { answers: true, ready: ['w-1'], away: ['w-2'] },
    );
    expect(parseOthers('SILENT\n').answers).toBe(false);
  });

  it.each([
    ['others', OTHER_SERVERS_SCRIPT],
    ['again', CLUSTER_DNS_AGAIN_SCRIPT],
    [
      'through the cluster',
      throughTheCluster(
        'p',
        'w-1',
        changeScript('c', { source: 'addresses', servers: ['9.9.9.10'] }),
      ),
    ],
  ])('is a script a shell can read: %s', (_, script) => {
    expect(() =>
      execFileSync('bash', ['-n'], { input: readWhole(script) }),
    ).not.toThrow();
  });
});
