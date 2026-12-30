import { notKeptOf } from './not-kept.core';

const app = (componentName: string, more: object = {}) =>
  ({
    componentName,
    imageRef: 'docker.io/library/redis:8-alpine',
    labels: { 'flui.cloud/db-engine': 'redis' },
    volumes: [],
    ...more,
  }) as never;
const component = (more: object) =>
  ({
    applicationId: 'a1',
    name: 'api',
    label: 'api',
    variables: [],
    jobs: [],
    addresses: [],
    configuration: {},
    image: { ref: 'api:1' },
    ...more,
  }) as never;

describe('what saving an instance does not keep', () => {
  it('is what a Redis without a volume has in memory', () => {
    const volumes = [{ name: 'data', mountPath: '/data' }];
    expect(
      notKeptOf([app('cache'), app('queue', { volumes })], { components: [] }),
    ).toEqual([
      expect.stringMatching(/not checked yet/),
      'What "cache" has is in memory only. It is not saved, and goes each time it stops.',
    ]);
  });

  it('is nothing when all of it is on volumes of its own', () => {
    const api = app('api', { imageRef: 'api:1', labels: {} });
    expect(notKeptOf([api], { components: [component({})] })).toEqual([]);
  });

  it('is what some files have beside what is in them, once they were saved', () => {
    const api = app('api', { imageRef: 'api:1', labels: {} });
    const { id } = api as { id: string };
    const told = (data: object) =>
      notKeptOf([api], { components: [] }, data as never);
    const saved = (more: object) => ({
      saved: { volumes: [{ app: id, sum: 'x', ...more }] },
    });
    const LOSES = [expect.stringMatching(/^Some files of "api" have extended/)];
    expect(told(saved({}))).toEqual([]);
    expect(told(saved({ losesAttributes: true }))).toEqual(LOSES);
    expect(told({ measured: { minutes: 1, losing: [] } })).toEqual([]);
    expect(told({ measured: { minutes: 1, losing: [id] } })).toEqual(LOSES);
  });

  it('is not known of what some files have beside, until it was looked at', () => {
    const volumes = [{ name: 'data', mountPath: '/data' }];
    const api = app('api', { imageRef: 'api:1', labels: {}, volumes });
    expect(notKeptOf([api], { components: [] }, null)).toEqual([
      expect.stringMatching(/is not checked yet/),
    ]);
  });
});
