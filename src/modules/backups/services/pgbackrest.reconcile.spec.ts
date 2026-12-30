jest.mock('@kubernetes/client-node', () => ({}));

import { restoredManifest } from '../../catalog/utils/restored-manifest.util';
import { withoutPrefixedKeys } from '../utils/db-restore-checks.util';
import { PgBackrestService } from './pgbackrest.service';

function restored(answers: (script: string) => string | Promise<string>) {
  const ran: string[] = [];
  const service = Object.assign(Object.create(PgBackrestService.prototype), {
    logger: { log: jest.fn(), warn: jest.fn() },
    resolveTarget: async () => ({ namespace: 'n' }),
    k8s: {
      execInPod: async (...args: unknown[]) => {
        const script = (args[4] as string[])[2];
        ran.push(script);
        return answers(script);
      },
    },
  }) as PgBackrestService;
  return { service, ran };
}
const isPrimary = (script: string) => script.includes('NOT pg_is_in_recovery');
const quiets = (script: string) => script.includes('pg_subscription');

describe('a restored PostgreSQL that received its data from another one', () => {
  it('starts without anything that follows the other one, on any image', () => {
    const service = Object.create(
      PgBackrestService.prototype,
    ) as PgBackrestService;
    const env = service.besideOriginalEnv();
    expect(env).toEqual({
      PGBACKREST_RECOVERY_OPTION: 'max_logical_replication_workers=0',
    });
    const { spec } = restoredManifest(
      { spec: { type: 'building-block', image: {}, env: [] } } as never,
      { job: 'j' },
      env,
    );
    expect(spec).toMatchObject({
      env: [{ name: 'PGBACKREST_RECOVERY_OPTION' }],
    });
    expect(withoutPrefixedKeys(env, 'FLUI_PG_')).toEqual({});
  });

  it('turns its subscriptions off before they may ever run, and says so', async () => {
    const { service, ran } = restored((script) =>
      isPrimary(script)
        ? 't'
        : quiets(script)
          ? 'FLUI_SUBSCRIPTION=orders in shop\nFLUI_SUBSCRIPTION=stock in shop\nFLUI_QUIET\n'
          : '',
    );
    const said = await service.reconcileAfterRestore('app-2');
    expect(said).toMatch(/off.*orders in shop, stock in shop/);
    const script = ran.find(quiets);
    expect(script.indexOf('DISABLE')).toBeGreaterThan(0);
    expect(script.indexOf('slot_name = NONE')).toBeGreaterThan(
      script.indexOf('DISABLE'),
    );
    expect(script.indexOf('max_logical_replication_workers')).toBeGreaterThan(
      script.indexOf('slot_name = NONE'),
    );
  });

  it('says nothing when it has none', async () => {
    const { service } = restored((script) =>
      isPrimary(script) ? 't' : 'FLUI_QUIET\n',
    );
    expect(await service.reconcileAfterRestore('app-2')).toBeNull();
  });

  it('is not a failure when they could not be turned off: they stay still', async () => {
    const { service } = restored((script) => {
      if (isPrimary(script)) return 't';
      if (quiets(script)) throw new Error('lost');
      return '';
    });
    expect(await service.reconcileAfterRestore('app-2')).toMatch(
      /max_logical_replication_workers/,
    );
  });

  it('is waited for until there is a reason not to', async () => {
    const looks = [null, null, 'It starts over and over.'];
    jest
      .spyOn(global, 'setTimeout')
      .mockImplementation(((f: () => void) => setImmediate(f)) as never);
    const { service } = restored(() => 'f');
    await expect(
      service.reconcileAfterRestore('app-2', async () => looks.shift()),
    ).rejects.toThrow(/over and over/);
    expect(looks).toEqual([]);
    jest.restoreAllMocks();
  });
});

describe('a PostgreSQL that finished being restored', () => {
  it('takes the new password, then forgets where it was restored from', async () => {
    const ran: string[] = [];
    const service = Object.assign(Object.create(PgBackrestService.prototype), {
      logger: { log: jest.fn() },
      resolveTarget: async () => ({ namespace: 'n' }),
      untilPrimary: async () => ran.push('primary'),
      k8s: {
        execInPod: async (...args: unknown[]) => {
          ran.push((args[4] as string[])[2]);
          return '';
        },
      },
    }) as PgBackrestService;

    await service.reconcileAfterRestore('app-2');

    expect(ran).toHaveLength(4);
    expect(ran[0]).toBe('primary');
    expect(ran[1]).toContain('WITH PASSWORD');
    expect(ran[2]).toContain('pg_subscription');
    expect(ran[3]).toContain('ALTER SYSTEM RESET');
    expect(ran[3]).toContain('restore_command');
    expect(ran[3]).toContain(
      'rm -f "$(dirname "$PGDATA")/pgbackrest.restore.conf"',
    );
  });
});

describe('a PostgreSQL whose data is back', () => {
  beforeEach(() =>
    jest
      .spyOn(global, 'setTimeout')
      .mockImplementation(((f: () => void) => setImmediate(f)) as never),
  );
  afterEach(() => jest.restoreAllMocks());

  const refusing = (what: RegExp, times: number) => {
    let left = times;
    return restored((script) => {
      if (isPrimary(script)) return 't';
      if (what.test(script) && left-- > 0) throw new Error('no answer');
      return 'FLUI_QUIET\n';
    });
  };

  it.each([/WITH PASSWORD/, /RESET %s/])(
    'is asked again when it did not answer once: %s',
    async (what) => {
      const { service } = refusing(what, 2);
      expect(await service.reconcileAfterRestore('app-2')).toBeNull();
    },
  );

  it.each([
    [/WITH PASSWORD/, /data is back.*password.*Sign in with that one and set/],
    [/RESET %s/, /data is back.*keys of the backup storage/],
  ])('is no failure when that never works: %s', async (what, said) => {
    const { service } = refusing(what, 1000);
    expect(await service.reconcileAfterRestore('app-2')).toMatch(said);
  });
});
