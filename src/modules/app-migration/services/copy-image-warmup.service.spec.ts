jest.mock('@kubernetes/client-node', () => ({}));

import {
  buildCopyImageWarmup,
  copyImageWarmupName,
  CopyImageWarmupService,
  everyNodeHasIt,
} from './copy-image-warmup.service';
import { KOPIA_IMAGE } from '../../backups/utils/kopia-repository.util';

/**
 * The restore was the first thing on the destination to need the copy image,
 * so its download ran inside the application's stop.
 */
describe('downloading the copy image before the stop', () => {
  const APP = '580b06e2-1111-2222-3333-444455556666';

  it('runs the copy image on the nodes the restore could use', () => {
    const ds: any = buildCopyImageWarmup({
      name: copyImageWarmupName(APP),
      namespace: 'p-personal',
      appId: APP,
    });
    expect(ds.kind).toBe('DaemonSet');
    expect(ds.metadata).toMatchObject({
      name: 'flui-copy-image-580b06e2',
      namespace: 'p-personal',
    });
    expect(ds.spec.template.spec.containers[0].image).toBe(KOPIA_IMAGE);
    expect(ds.spec.template.spec.nodeSelector).toBeUndefined();
  });

  it('keeps to the one node when the data lives on one node', () => {
    const ds: any = buildCopyImageWarmup({
      name: 'n',
      namespace: 'ns',
      appId: APP,
      nodeName: 'dst-worker-2',
    });
    expect(ds.spec.template.spec.nodeSelector).toEqual({
      'kubernetes.io/hostname': 'dst-worker-2',
    });
  });

  it('is done once every scheduled copy runs', () => {
    expect(everyNodeHasIt({ desiredNumberScheduled: 2, numberReady: 2 })).toBe(
      true,
    );
    expect(everyNodeHasIt({ desiredNumberScheduled: 2, numberReady: 1 })).toBe(
      false,
    );
    expect(everyNodeHasIt({ desiredNumberScheduled: 0, numberReady: 0 })).toBe(
      false,
    );
    expect(everyNodeHasIt(undefined)).toBe(false);
  });

  const k8s = (status: any, applyFails = false) => ({
    applyManifest: jest.fn(async () => {
      if (applyFails) throw new Error('quota exceeded');
      return [];
    }),
    readObject: jest.fn(async () => ({ status })),
    deleteObject: jest.fn(async () => undefined),
  });

  it('waits for every node, then removes what it ran', async () => {
    const client = k8s({ desiredNumberScheduled: 1, numberReady: 1 });
    const done = await new CopyImageWarmupService(client as any).warm({
      kubeconfig: 'kc',
      namespace: 'ns',
      appId: APP,
    });
    expect(done).toBe(true);
    expect(client.deleteObject).toHaveBeenCalledWith(
      'kc',
      'apps/v1',
      'DaemonSet',
      'flui-copy-image-580b06e2',
      'ns',
    );
  });

  it('never fails the move, and still cleans up', async () => {
    const client = k8s(undefined, true);
    const done = await new CopyImageWarmupService(client as any).warm({
      kubeconfig: 'kc',
      namespace: 'ns',
      appId: APP,
    });
    expect(done).toBe(false);
    expect(client.deleteObject).toHaveBeenCalled();
  });
});
