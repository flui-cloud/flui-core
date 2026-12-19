import {
  previousApplied,
  prunesDroppedFields,
  withDroppedFieldsRemoved,
} from './merge-patch-removals.util';

const deployment = (podSpec: Record<string, unknown>) => ({
  apiVersion: 'apps/v1',
  kind: 'Deployment',
  metadata: { name: 'probe', namespace: 'p-personal' },
  spec: { replicas: 1, template: { spec: podSpec } },
});

describe('withDroppedFieldsRemoved', () => {
  it('removes the init containers and volume a restore added once the row stops rendering them', () => {
    const previous = deployment({
      initContainers: [{ name: 'flui-restore-data' }],
      containers: [{ name: 'probe' }],
      volumes: [{ name: 'data' }, { name: 'flui-restore-kopia-work' }],
    });
    const desired = deployment({
      containers: [{ name: 'probe' }],
      volumes: [{ name: 'data' }],
    });

    const patch = withDroppedFieldsRemoved(previous, desired) as any;

    expect(patch.spec.template.spec.initContainers).toBeNull();
    expect(patch.spec.template.spec.volumes).toEqual([{ name: 'data' }]);
    expect(patch.spec.replicas).toBe(1);
  });

  it('removes a map entry the new render dropped and keeps the ones it still has', () => {
    const previous = deployment({ nodeSelector: { node: 'gone', zone: 'a' } });
    const desired = deployment({ nodeSelector: { zone: 'a' } });

    const patch = withDroppedFieldsRemoved(previous, desired) as any;

    expect(patch.spec.template.spec.nodeSelector).toEqual({
      node: null,
      zone: 'a',
    });
  });

  it('leaves alone what no apply of Flui wrote', () => {
    const desired = deployment({ containers: [{ name: 'probe' }] });

    expect(withDroppedFieldsRemoved(null, desired)).toEqual(desired);
  });

  it('does not change the desired object it was given', () => {
    const previous = deployment({ initContainers: [{ name: 'x' }] });
    const desired = deployment({ containers: [{ name: 'probe' }] });
    const before = JSON.stringify(desired);

    withDroppedFieldsRemoved(previous, desired);

    expect(JSON.stringify(desired)).toBe(before);
  });
});

describe('previousApplied', () => {
  it('reads the annotation the previous apply left', () => {
    const live = {
      metadata: {
        annotations: {
          'kubectl.kubernetes.io/last-applied-configuration':
            '{"kind":"Deployment"}',
        },
      },
    };

    expect(previousApplied(live)).toEqual({ kind: 'Deployment' });
  });

  it('is null without the annotation or when it does not parse', () => {
    expect(previousApplied({ metadata: {} })).toBeNull();
    expect(
      previousApplied({
        metadata: {
          annotations: {
            'kubectl.kubernetes.io/last-applied-configuration': '{not json',
          },
        },
      }),
    ).toBeNull();
  });
});

describe('prunesDroppedFields', () => {
  it('covers the kinds with a pod template and nothing else', () => {
    expect(prunesDroppedFields('Deployment')).toBe(true);
    expect(prunesDroppedFields('StatefulSet')).toBe(true);
    expect(prunesDroppedFields('Service')).toBe(false);
    expect(prunesDroppedFields('PersistentVolumeClaim')).toBe(false);
  });
});
