import type * as k8s from '@kubernetes/client-node';
import { imagesStillDownloading } from './image-download.util';

const IMAGE = 'ghcr.io/acme/web:1';

const pod = (reason: string, deleting = false): k8s.V1Pod => ({
  metadata: {
    name: 'web-1',
    ...(deleting && { deletionTimestamp: new Date() }),
  },
  status: {
    containerStatuses: [
      {
        name: 'web',
        image: IMAGE,
        imageID: '',
        ready: false,
        restartCount: 0,
        state: { waiting: { reason } },
      },
    ],
  },
});

const event = (reason: string, minute: number, message = ''): k8s.CoreV1Event =>
  ({
    reason,
    message,
    lastTimestamp: new Date(Date.UTC(2026, 11, 14, 5, minute)),
    involvedObject: {},
    metadata: {},
  }) as k8s.CoreV1Event;

const dropped = `Failed to pull image "${IMAGE}": read tcp 10.0.0.2:41234->140.82.121.33:443: read: connection reset by peer`;
const missing = `Failed to pull image "${IMAGE}": rpc error: code = NotFound desc = failed to resolve reference "${IMAGE}": ${IMAGE}: not found`;

describe('telling an image still on its way from one that will never come', () => {
  it('counts a pod whose image the node is downloading now', () => {
    expect(
      imagesStillDownloading(pod('ContainerCreating'), [
        event('Scheduled', 1),
        event('Pulling', 2),
      ]),
    ).toEqual([IMAGE]);
  });

  it('does not count a pod that already has its image and is starting', () => {
    expect(
      imagesStillDownloading(pod('ContainerCreating'), [
        event('Pulling', 2),
        event('Pulled', 6),
      ]),
    ).toEqual([]);
  });

  it('counts a download that broke off and that the node will try again', () => {
    expect(
      imagesStillDownloading(pod('ImagePullBackOff'), [
        event('Pulling', 2),
        event('Failed', 4, dropped),
        event('BackOff', 5),
      ]),
    ).toEqual([IMAGE]);
  });

  it('does not count an image the registry says does not exist', () => {
    expect(
      imagesStillDownloading(pod('ErrImagePull'), [
        event('Pulling', 2),
        event('Failed', 3, missing),
        event('Failed', 3, 'Error: ErrImagePull'),
      ]),
    ).toEqual([]);
  });

  it('keeps counting when "not found" came right after a dropped connection', () => {
    expect(
      imagesStillDownloading(pod('ImagePullBackOff'), [
        event('Failed', 3, dropped),
        event('Failed', 5, missing),
      ]),
    ).toEqual([IMAGE]);
  });

  it('does not count a pod on its way out', () => {
    expect(
      imagesStillDownloading(pod('ContainerCreating', true), [
        event('Pulling', 2),
      ]),
    ).toEqual([]);
  });
});
