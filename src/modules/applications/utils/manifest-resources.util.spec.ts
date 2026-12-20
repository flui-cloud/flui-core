import { manifestResourcesToApplication } from './manifest-resources.util';

describe('manifestResourcesToApplication', () => {
  it('turns requests and limits into the per-resource shape the workload is generated from', () => {
    expect(
      manifestResourcesToApplication({
        requests: { cpu: '10m', memory: '16Mi' },
        limits: { cpu: '250m', memory: '64Mi' },
      }),
    ).toEqual({
      cpu: { request: '10m', limit: '250m' },
      memory: { request: '16Mi', limit: '64Mi' },
    });
  });

  it('keeps only what the manifest states', () => {
    expect(
      manifestResourcesToApplication({ limits: { memory: '512Mi' } }),
    ).toEqual({ memory: { limit: '512Mi' } });
  });

  it('has nothing to say for a manifest without requests or limits', () => {
    expect(manifestResourcesToApplication(undefined)).toBeUndefined();
    expect(manifestResourcesToApplication({})).toBeUndefined();
    expect(
      manifestResourcesToApplication({ requests: {}, limits: {} }),
    ).toBeUndefined();
  });
});
