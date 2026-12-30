jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { DbRestoreDatabase } from './db-restore/restore-database';
import { DbRestorePlanner } from './db-restore/restore-planner';
import { CatalogInstallStatus } from '../../catalog/enums/catalog-install-status.enum';

const at = (time: string) => new Date(`2026-12-30T${time}Z`);
const MOMENT = at('17:01:08');

interface World {
  engine?: 'postgres' | 'mariadb';
  /** When each change was made and when it reached the storage, in the order Flui looks. */
  changes: Array<{ made: string; saved: string }>;
  /** The time each look at the storage happens, by Flui or by a new database. */
  clock: string[];
  /** Made by an earlier run: what it has, and when it was told to stop. */
  standing?: { data: string[]; until?: string };
  /** Copies of it after the one of 16:00, which is always there. */
  copies?: Array<{ began: string; saved: string }>;
  /** How many of the new databases cannot say up to when their data goes. */
  mute?: number;
  /** Filled with what is taken away. */
  removed?: string[];
  /** The server does not know when it last archived: only its base copy, of 16:00, is known. */
  unknownArchive?: boolean;
}

/** A storage that goes on receiving changes while a database is restored from it. */
async function restoreFrom(world: World) {
  const engineName = world.engine ?? 'postgres';
  const postgres = engineName === 'postgres';
  let now = at(world.clock[0]);
  const ticks = [...world.clock];
  const look = () => {
    now = ticks.length ? at(ticks.shift()) : now;
    return world.changes.filter((c) => at(c.saved) <= now);
  };
  const installs: Array<Record<string, any>> = [];
  const removed = world.removed ?? [];
  let mute = world.mute ?? 0;
  const copies = () =>
    [{ began: '16:00:00', saved: '16:00:10' }, ...(world.copies ?? [])].filter(
      (c) => at(c.saved) <= now,
    );
  const read = (id: string, target?: Date) => {
    const there = look();
    const copy = copies()
      .filter((c) => !target || at(c.saved) < target)
      .at(-1);
    const kept = there.filter((c) => !target || at(c.made) <= target);
    return {
      id,
      userId: 'u1',
      displayName: id,
      applicationIds: [`app-${id}`],
      data: kept.map((c) => c.made),
      replayed: kept.map((c) => c.made).filter((m) => at(m) > at(copy.began)),
      copy: copy.began,
      // Postgres does not come up when no later change shows it the moment.
      status:
        postgres && target && kept.length === there.length
          ? CatalogInstallStatus.FAILED
          : CatalogInstallStatus.RUNNING,
    };
  };
  const engine = {
    engine: engineName,
    replaysToEndWithoutTarget: postgres,
    info: jest.fn(async () => {
      const saved = look().map((c) => at(c.saved).toISOString());
      return {
        backupCount: 1,
        oldestRecoverable: at('16:00:00').toISOString(),
        newestRecoverable: world.unknownArchive
          ? at('16:00:00').toISOString()
          : (saved.at(-1) ?? null),
      };
    }),
    endedBeforeTarget: async (app: string) =>
      installs.find((i) => `app-${i.id}` === app)?.status ===
      CatalogInstallStatus.FAILED,
    ...(postgres
      ? {
          lastChangeOf: async (app: string) => {
            if (mute-- > 0) return null;
            const { data, replayed, copy } = installs.find(
              (i) => `app-${i.id}` === app,
            );
            const last = [...(replayed ?? data)].sort().at(-1);
            return last
              ? { at: at(last), beforeCopy: false }
              : { at: at(copy), beforeCopy: true };
          },
        }
      : {}),
  };
  const standing = world.standing && {
    id: 'standing',
    userId: 'u1',
    displayName: 'standing',
    applicationIds: ['app-standing'],
    data: world.standing.data,
    status: CatalogInstallStatus.RUNNING,
    restored: { job: 'rj-1', until: world.standing.until },
  };
  if (standing) installs.push(standing);
  const row: Record<string, any> = {};
  const ctx = {
    restoreJobId: 'rj-1',
    restore: { userId: 'u1' },
    artifact: { id: 'art-1', engineRef: 'base', createdAt: at('16:00:00') },
    sourceAppId: 'source',
    newInstall: { name: 'restored', clusterId: 'c1' },
    summary: {},
    requestedTarget: MOMENT,
  };
  const planner = new DbRestorePlanner(
    {} as never,
    {} as never,
    {
      findLatestDbArtifactForApp: async () => ({
        id: 'art-1',
        createdAt: at(copies().at(-1).saved),
      }),
    } as never,
    {} as never,
  );
  const database = new DbRestoreDatabase(
    {} as never,
    { findOne: async () => null } as never,
    {
      findOne: async ({ where }: any) =>
        installs.find((i) => i.id === where.id),
    } as never,
    {
      update: async (_id: string, patch: object) => {
        Object.assign(row, patch);
      },
    } as never,
    {
      install: async (_slug: string, asked: any, ...rest: any[]) => {
        const made = {
          ...read(`i${installs.length}`, asked.envOverrides.target),
          restored: rest.at(-1),
        };
        installs.push(made);
        return { install: made };
      },
    } as never,
    {
      assertTurn: async () => undefined,
      setStep: async () => undefined,
    } as never,
    {
      isDeleted: async () => false,
      remove: async (_mine: unknown, i: { id: string }) => removed.push(i.id),
    } as never,
    planner,
  );
  const initial = await planner.initialPlan(ctx as never, engine as never);
  const envFor = (p: { recoveryTargetTime?: Date }) =>
    ({ target: p.recoveryTargetTime }) as never;
  const made = await database.installRestored(
    { restoreJobId: 'rj-1', operationId: 'op-1' } as never,
    ctx as never,
    engine as never,
    { slug: 'db', takes: {} } as never,
    {
      initial,
      envFor,
      firstEnv: envFor(initial),
      standing: (standing ?? null) as never,
    },
  );
  return {
    data: (made.install as unknown as { data: string[] }).data,
    failed: made.failed,
    removed,
    told: row.previewResult,
  };
}

const KEPT = { made: '17:00:50', saved: '17:01:02' };
const MISTAKE = { made: '17:01:14', saved: '17:02:20' };

/** The change of after the moment arrives before the new database reads them. */
const LOOKS = {
  mariadb: ['17:01:49', '17:04:10'],
  postgres: ['17:01:49', '17:04:10', '17:05:00'],
};

describe('a database brought back to a moment', () => {
  it.each(['mariadb', 'postgres'] as const)(
    '%s: never has a change made after it, though it arrived while the restore was prepared',
    async (engine) => {
      const { data, failed } = await restoreFrom({
        engine,
        changes: [KEPT, MISTAKE],
        clock: LOOKS[engine],
      });
      expect(failed).toBeNull();
      expect(data).toEqual([KEPT.made]);
    },
  );

  it.each(['mariadb', 'postgres'] as const)(
    '%s: has a change made before it that arrived meanwhile',
    async (engine) => {
      const late = { made: '17:01:05', saved: '17:02:20' };
      const { data } = await restoreFrom({
        engine,
        changes: [KEPT, late, MISTAKE],
        clock: LOOKS[engine],
      });
      expect(data).toEqual([KEPT.made, late.made]);
    },
  );

  it('is made once when nothing arrived meanwhile', async () => {
    const { data, removed } = await restoreFrom({
      changes: [KEPT],
      clock: ['17:01:49', '17:04:10'],
    });
    expect(data).toEqual([KEPT.made]);
    expect(removed).toEqual([]);
  });

  it('is made once though the storage goes on receiving what has no change after it', async () => {
    const late = { made: '17:01:05', saved: '17:03:00' };
    const { data, removed } = await restoreFrom({
      changes: [KEPT, late],
      clock: ['17:01:49', '17:04:10', '17:05:00'],
    });
    expect(data).toEqual([KEPT.made, late.made]);
    expect(removed).toEqual([]);
  });

  it('is kept when nobody knows any more up to when changes were archived', async () => {
    const { data, removed } = await restoreFrom({
      changes: [KEPT, MISTAKE],
      clock: ['19:00:00'],
      unknownArchive: true,
    });
    expect(removed).toHaveLength(1);
    expect(data).toEqual([KEPT.made]);
  });

  it('is kept when a change was made within the same second', async () => {
    const { data } = await restoreFrom({
      changes: [KEPT, { made: '17:01:08.500', saved: '17:01:08' }],
      clock: ['17:01:49'],
    });
    expect(data).toEqual([KEPT.made]);
  });

  it('is made again when the change arrived after Postgres said there was none', async () => {
    const late = { made: '17:01:05', saved: '17:01:20' };
    const { data, removed } = await restoreFrom({
      changes: [KEPT, late, MISTAKE],
      clock: ['17:01:49', '17:02:00', '17:03:00', '17:04:00'],
    });
    expect(removed).toHaveLength(2);
    expect(data).toEqual([KEPT.made, late.made]);
  });

  it('is accepted when Postgres said there was none and none is there', async () => {
    const late = { made: '17:01:05', saved: '17:01:20' };
    const { data, removed, told } = await restoreFrom({
      changes: [KEPT, late],
      clock: ['17:01:49', '17:02:00', '17:03:00'],
    });
    expect(removed).toHaveLength(1);
    expect(data).toEqual([KEPT.made, late.made]);
    expect(told.warning).toMatch(/nothing from the moment you chose on/);
  });

  describe('of one that is quiet, with a copy taken after the moment', () => {
    const copies = [{ began: '17:30:00', saved: '17:30:20' }];

    it('is kept, for nothing was made between the two', async () => {
      const { data, removed } = await restoreFrom({
        changes: [KEPT, { made: '17:00:55', saved: '17:30:19' }],
        copies,
        clock: ['18:00:00'],
      });
      expect(data).toEqual([KEPT.made, '17:00:55']);
      expect(removed).toHaveLength(1);
    });

    it('is not trusted when that copy came after Postgres had looked', async () => {
      const { data } = await restoreFrom({
        changes: [
          KEPT,
          { made: '17:01:05', saved: '17:01:20' },
          { made: '17:20:00', saved: '17:30:10' },
        ],
        copies,
        clock: ['17:19:00', '17:19:10', '17:31:00', '17:32:00'],
      });
      expect(data).toEqual([KEPT.made, '17:01:05']);
    });
  });

  it('is not taken on trust from a database that cannot say where it ended', async () => {
    const { data, removed } = await restoreFrom({
      changes: [KEPT, MISTAKE],
      clock: LOOKS.postgres,
      mute: 1,
    });
    expect(removed).toHaveLength(1);
    expect(data).toEqual([KEPT.made]);
  });

  it('is asked of another one when the first cannot say and nothing came after', async () => {
    const { data, removed } = await restoreFrom({
      changes: [KEPT],
      clock: ['17:01:49'],
      mute: 1,
    });
    expect(removed).toHaveLength(2);
    expect(data).toEqual([KEPT.made]);
  });

  it('is not said to be back, and leaves nothing, when none can say', async () => {
    const removed: string[] = [];
    await expect(
      restoreFrom({
        changes: [KEPT],
        clock: ['17:01:49'],
        mute: 9,
        removed,
      }),
    ).rejects.toThrow(/nothing from after the moment you chose/);
    expect(removed).toEqual(['i0', 'i1', 'i2']);
  });

  it.each<[string, World['engine'], World['standing'], number]>([
    ['has more', 'postgres', { data: ['17:00:50', '17:01:14'] }, 1],
    ['has no more', 'postgres', { data: ['17:00:50'] }, 0],
    [
      'was told to stop there',
      'mariadb',
      { data: ['17:00:50'], until: MOMENT.toISOString() },
      0,
    ],
    [
      'was told to go on until now',
      'mariadb',
      { data: ['17:00:50', '17:01:14'], until: at('17:01:49').toISOString() },
      1,
    ],
    ['was not marked', 'mariadb', { data: ['17:00:50', '17:01:14'] }, 1],
  ])(
    'is what a run that is taken up again ends with, when what it finds %s',
    async (_what, engine, standing, again) => {
      const { data, removed } = await restoreFrom({
        engine,
        changes: [KEPT, MISTAKE],
        clock: ['17:05:00'],
        standing,
      });
      expect(removed).toHaveLength(again);
      expect(data).toEqual([KEPT.made]);
    },
  );
});
