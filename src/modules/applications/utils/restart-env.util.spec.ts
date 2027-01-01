import { ApplicationEnvVar } from '../interfaces/source-config.interface';
import { containersToRestart, envSourcesOf, keyHeld } from './restart-env.util';

const app = { id: 'app-1', slug: 'shop' };
const plain = (name: string) => ({
  name,
  valueFrom: { configMapKeyRef: { name: 'shop-config', key: name } },
});
const secret = (name: string) => ({
  name,
  valueFrom: { secretKeyRef: { name: 'shop-secret', key: name } },
});
const running = (
  env: unknown[] | undefined,
  id = 'app-1',
  container = 'shop',
) =>
  ({
    metadata: { labels: { 'flui-app-id': id } },
    spec: {
      template: {
        spec: {
          containers: [
            { name: 'helper', image: 'h', env: [plain('GONE')] },
            { name: container, image: 'i', env },
          ],
        },
      },
    },
  }) as never;
const keyOf = (e: ApplicationEnvVar): string => {
  if (e.externalSecretRef) {
    const { secretName, key } = e.externalSecretRef;
    return keyHeld('Secret', secretName, key);
  }
  return e.secret
    ? keyHeld('Secret', 'shop-secret', e.name)
    : keyHeld('ConfigMap', 'shop-config', e.name);
};
const restarted = (
  wanted: ApplicationEnvVar[],
  workload: never,
  held = wanted.map(keyOf),
) => containersToRestart(app, wanted, workload, new Set(held));
const mainEnv = (...args: Parameters<typeof restarted>) =>
  restarted(...args)?.find((c) => c.name === 'shop')?.env;

describe('the containers a restart starts', () => {
  it('read the variables saved after the last deploy', () => {
    const wanted = [
      { name: 'A', value: '1' },
      { name: 'KEY', value: 'x', secret: true },
    ];
    expect(mainEnv(wanted, running([plain('A')]))).toEqual([
      plain('A'),
      secret('KEY'),
    ]);
    expect(mainEnv(wanted, running(undefined))).toEqual([
      plain('A'),
      secret('KEY'),
    ]);
  });

  it('no longer read a deleted variable, which would keep them from starting', () => {
    expect(
      mainEnv(
        [],
        running([plain('A'), { name: 'B', value: 'b' }, secret('C')]),
      ),
    ).toEqual([{ name: 'B', value: 'b' }]);
  });

  it('read a variable that became secret from where it is now', () => {
    expect(
      mainEnv([{ name: 'A', value: '1', secret: true }], running([plain('A')])),
    ).toEqual([secret('A')]);
  });

  it('leave out a variable that is saved and not in the cluster yet', () => {
    const wanted = [
      { name: 'A', value: '1' },
      { name: 'NEW', value: '2' },
      { name: 'MOVED', value: 'x', secret: true },
    ];
    const live = running([plain('A'), plain('MOVED')]);
    const held = ['A', 'MOVED'].map((k) =>
      keyHeld('ConfigMap', 'shop-config', k),
    );
    expect(restarted(wanted, live, held)).toBeNull();
  });

  it('keep a variable that is no longer saved for as long as it can be read', () => {
    const held = [keyHeld('ConfigMap', 'shop-config', 'A')];
    expect(restarted([], running([plain('A')]), held)).toBeNull();
  });

  it('are checked against every object a variable comes from', () => {
    const wanted = [
      {
        name: 'E',
        value: '',
        externalSecretRef: { secretName: 'o', key: 'k' },
      },
    ];
    expect(envSourcesOf('shop', wanted)).toEqual([
      { kind: 'ConfigMap', name: 'shop-config' },
      { kind: 'Secret', name: 'shop-secret' },
      { kind: 'Secret', name: 'o' },
    ]);
  });

  it('keep everything else of every container', () => {
    const [helper, main] = restarted([], running([plain('A')]))!;
    expect(helper).toEqual({
      name: 'helper',
      image: 'h',
      env: [plain('GONE')],
    });
    expect(main).toEqual({ name: 'shop', image: 'i', env: [] });
  });

  it('stay as they are when they already read every saved variable', () => {
    const external = {
      name: 'E',
      value: '',
      externalSecretRef: { secretName: 'other', key: 'k' },
    };
    const live = running([
      plain('A'),
      { name: 'E', valueFrom: { secretKeyRef: { name: 'other', key: 'k' } } },
    ]);
    expect(restarted([{ name: 'A', value: '2' }, external], live)).toBeNull();
    expect(restarted([], running(undefined))).toBeNull();
  });

  it('stay as they are for what Flui did not write', () => {
    const foreign = [
      {
        name: 'POD_IP',
        valueFrom: { fieldRef: { fieldPath: 'status.podIP' } },
      },
      { name: 'FIXED', value: 'yes' },
      { name: 'X', valueFrom: { secretKeyRef: { name: 'another', key: 'X' } } },
    ];
    expect(
      restarted([{ name: 'FIXED', value: 'no' }], running(foreign)),
    ).toBeNull();
    expect(restarted([], running([plain('A')], 'another-app'))).toBeNull();
    expect(restarted([], running([plain('A')], 'app-1', 'other'))).toBeNull();
  });
});
