import type * as k8s from '@kubernetes/client-node';
import {
  imageNotArriving,
  imagesStillDownloading,
  willNotArrive,
} from './image-download.util';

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

describe('giving up on an image that does not arrive', () => {
  const now = new Date(Date.UTC(2026, 11, 14, 6, 0)).getTime();
  const ago = (minutes: number) => new Date(now - minutes * 60_000);
  const happened = (
    reason: string,
    first: number,
    last: number,
    message = '',
  ) =>
    ({
      reason,
      message,
      firstTimestamp: ago(first),
      lastTimestamp: ago(last),
    }) as unknown as k8s.CoreV1Event;
  const told = (reason: string, events: k8s.CoreV1Event[]) =>
    willNotArrive(imageNotArriving(pod(reason)), events, now);

  it.each([
    ['one that is not there, after a few minutes', missing, 6, true],
    ['one that is not there, at first', missing, 4, false],
    [
      'a connection that drops, for as long as it may come back',
      dropped,
      14,
      false,
    ],
    ['a connection that drops, after that', dropped, 16, true],
  ])('says it of %s', (_what, message, first, expected) => {
    const events = [
      happened('Pulling', 30, 2),
      happened('Failed', first, 2, message),
      happened('Failed', first, 2, 'Error: ErrImagePull'),
      happened('BackOff', first, 1),
    ];
    expect(told('ImagePullBackOff', events)).toBe(expected);
    expect(told('ErrImagePull', events)).toBe(expected);
  });

  it('waits when any of the answers was of a connection that dropped', () => {
    const events = [
      happened('Failed', 10, 2, missing),
      happened('Failed', 10, 5, dropped),
    ];
    expect(told('ImagePullBackOff', events)).toBe(false);
  });

  it('leaves alone one that is downloading again, however long ago it failed', () => {
    const events = [
      happened('Failed', 40, 20, dropped),
      happened('Pulling', 60, 19),
    ];
    expect(told('ImagePullBackOff', events)).toBe(false);
  });

  it('does not count the time another image took', () => {
    const other = missing.replaceAll(IMAGE, 'ghcr.io/acme/other:1');
    const events = [
      happened('Failed', 30, 25, other),
      happened('Failed', 1, 1, missing),
    ];
    expect(told('ErrImagePull', events)).toBe(false);
  });

  it('says it at once of a name that is not one, and never of what it cannot tell', () => {
    expect(told('InvalidImageName', [])).toBe(true);
    expect(told('ImagePullBackOff', [])).toBe(false);
    expect(imageNotArriving(pod('ContainerCreating'))).toBeUndefined();
    expect(imageNotArriving(pod('CrashLoopBackOff'))).toBeUndefined();
  });

  it('looks at what runs before the others too', () => {
    const { status } = pod('ErrImagePull');
    const initContainerStatuses = status.containerStatuses;
    const waiting = pod('PodInitializing').status.containerStatuses;
    expect(
      imageNotArriving({
        status: { initContainerStatuses, containerStatuses: waiting },
      }),
    ).toEqual({ image: IMAGE, reason: 'ErrImagePull' });
  });
});
