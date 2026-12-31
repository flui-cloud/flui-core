import { StorageBackendProvider } from '../../storage/enums/storage-backend-provider.enum';
import {
  PlatformReadinessInput,
  conditionsWorthAnAlert,
  evaluatePlatformReadiness,
} from './platform-readiness.util';

const lastSuccessAt = new Date('2026-12-20T03:00:00Z');

function ready(): PlatformReadinessInput {
  return {
    controlProvider: 'hetzner',
    policy: {
      id: 'p1',
      enabled: true,
      recipient: 'age1abc',
      lastSuccessAt,
    },
    destinations: [
      {
        name: 'offsite',
        provider: StorageBackendProvider.SCALEWAY_OBJECT_STORAGE,
      },
    ],
    lastAddedAt: new Date('2026-12-19T10:00:00Z'),
    undecidedVolumes: 0,
  };
}

function byId(input: PlatformReadinessInput) {
  return Object.fromEntries(
    evaluatePlatformReadiness(input).map((c) => [c.id, c]),
  );
}

describe('evaluatePlatformReadiness', () => {
  it('holds every condition for a protected installation', () => {
    const conditions = evaluatePlatformReadiness(ready());
    expect(conditions.map((c) => c.id)).toEqual([
      'policy',
      'destination',
      'off-provider',
      'recipient',
      'fresh-backup',
      'decisions',
    ]);
    expect(conditions.every((c) => c.ok && !c.fix)).toBe(true);
  });

  it('points a missing platform backup at enabling one, and a paused one at resuming it', () => {
    expect(byId({ ...ready(), policy: null }).policy).toMatchObject({
      ok: false,
      fix: 'flui backup platform setup',
    });
    const paused = { ...ready().policy!, enabled: false };
    expect(byId({ ...ready(), policy: paused }).policy).toMatchObject({
      ok: false,
      fix: 'flui backup policy resume p1',
    });
  });

  it('fails the off-provider condition when every copy sits at the provider of the control cluster', () => {
    const c = byId({
      ...ready(),
      destinations: [
        {
          name: 'local',
          provider: StorageBackendProvider.HETZNER_OBJECT_STORAGE,
        },
      ],
    });
    expect(c.destination.ok).toBe(true);
    expect(c['off-provider']).toMatchObject({ ok: false });
    expect(c['off-provider'].says).toContain('refuses to run there');
    expect(c['off-provider'].fix).toContain(
      'flui backup policy accept-same-provider p1',
    );
  });

  it('passes the off-provider condition, still naming the risk, once a copy at the provider of the control cluster was accepted', () => {
    const c = byId({
      ...ready(),
      policy: { ...ready().policy!, sameProviderAccepted: true },
      destinations: [
        {
          name: 'local',
          provider: StorageBackendProvider.HETZNER_OBJECT_STORAGE,
        },
      ],
    });
    expect(c['off-provider'].ok).toBe(true);
    expect(c['off-provider'].says).toContain('losing that provider');
  });

  it('passes an endpoint Flui cannot place, saying it cannot tell', () => {
    const c = byId({
      ...ready(),
      destinations: [{ name: 'minio', provider: StorageBackendProvider.MINIO }],
    });
    expect(c['off-provider'].ok).toBe(true);
    expect(c['off-provider'].says).toContain('cannot tell');
  });

  it('accepts any storage when the control cluster runs on a provider with no storage of its own', () => {
    const c = byId({
      ...ready(),
      controlProvider: 'contabo',
      destinations: [{ name: 'minio', provider: StorageBackendProvider.MINIO }],
    });
    expect(c['off-provider'].ok).toBe(true);
  });

  it('asks for nowhere-to-write and off-provider together when there is no destination', () => {
    const c = byId({ ...ready(), destinations: [] });
    expect(c.destination).toMatchObject({
      ok: false,
      fix: 'flui backup platform setup',
    });
    expect(c['off-provider'].ok).toBe(false);
  });

  it('asks for a platform key when the policy has no recipient', () => {
    const policy = { ...ready().policy!, recipient: null };
    expect(byId({ ...ready(), policy }).recipient).toMatchObject({
      ok: false,
      fix: 'flui backup platform setup',
    });
  });

  it('treats a backup older than the newest addition as stale', () => {
    const c = byId({
      ...ready(),
      lastAddedAt: new Date('2026-12-20T09:00:00Z'),
    });
    expect(c['fresh-backup']).toMatchObject({
      ok: false,
      fix: 'flui backup job run --policy p1',
    });
  });

  it('treats a policy that never succeeded as not fresh', () => {
    const policy = { ...ready().policy!, lastSuccessAt: null };
    expect(byId({ ...ready(), policy })['fresh-backup'].ok).toBe(false);
  });

  it('counts the volumes still waiting for a decision', () => {
    expect(byId({ ...ready(), undecidedVolumes: 1 }).decisions.says).toBe(
      '1 volume with data needs a backup decision',
    );
    expect(byId({ ...ready(), undecidedVolumes: 3 }).decisions).toMatchObject({
      ok: false,
      says: '3 volumes with data need a backup decision',
      fix: 'flui backup status',
    });
  });
});

describe('conditionsWorthAnAlert', () => {
  const added = new Date('2026-12-20T09:00:00Z');
  const input = () => ({ ...ready(), lastAddedAt: added });

  it('leaves a fresh addition to the schedule', () => {
    expect(
      conditionsWorthAnAlert(input(), new Date('2026-12-20T20:00:00Z')),
    ).toEqual([]);
  });

  it('alerts once the schedule had a day to copy it', () => {
    const failing = conditionsWorthAnAlert(
      input(),
      new Date('2026-12-21T12:00:00Z'),
    );
    expect(failing.map((c) => c.id)).toEqual(['fresh-backup']);
  });

  it('gives no grace when no backup ever succeeded', () => {
    const policy = { ...ready().policy!, lastSuccessAt: null };
    const failing = conditionsWorthAnAlert(
      { ...input(), policy },
      new Date('2026-12-20T10:00:00Z'),
    );
    expect(failing.map((c) => c.id)).toEqual(['fresh-backup']);
  });
});

describe('a generic bucket at the provider of the control cluster', () => {
  const at = (endpoint: string): PlatformReadinessInput => ({
    ...ready(),
    controlProvider: 'aws',
    destinations: [
      { name: 'mine', provider: StorageBackendProvider.GENERIC_S3, endpoint },
    ],
  });

  it('is told apart by its endpoint', () => {
    expect(
      byId(at('https://s3.eu-west-1.amazonaws.com'))['off-provider'].ok,
    ).toBe(false);
    expect(byId(at('https://minio.example.org'))['off-provider'].ok).toBe(true);
  });
});
