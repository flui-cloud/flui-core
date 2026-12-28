import { watchRelease } from './release.watch';

const APP = '9f68e8cd-1259-44eb-bcaa-74beeef24ba1';
const OTHER = '1b1d3a5e-0c0f-4d0e-9a51-1c8a3f6f0a11';
const SINCE = new Date('2026-12-27T10:00:00Z');
const AFTER = new Date('2026-12-27T10:01:00Z');
const BEFORE = new Date('2026-12-27T09:00:00Z');

const app = (over: object = {}) => ({
  id: APP,
  name: 'shop',
  status: 'awaiting_build',
  error: null,
  buildStartedAt: AFTER,
  deletedAt: null,
  ...over,
});
const build = (over: object = {}) => ({
  id: 'build-1',
  status: 'BUILDING',
  commitSha: 'abcdef1234567',
  imageRef: null,
  error: null,
  createdAt: AFTER,
  ...over,
});
const deploy = (over: object = {}) => ({
  id: 'op-1',
  kind: 'deploy_application',
  status: 'IN_PROGRESS',
  error: null,
  buildId: null,
  imageRef: null,
  ...over,
});

function look(
  rows: { apps?: any[]; builds?: any[]; operations?: any[] },
  result: unknown = { applicationId: APP, status: 'AWAITING_BUILD' },
  over: object = {},
) {
  const query = async (sql: string, [id]: string[]) => {
    if (sql.includes('FROM applications')) {
      return (rows.apps ?? []).filter((row) => row.id === id);
    }
    const own = (row: any) => (row.applicationId ?? APP) === id;
    return (
      (sql.includes('FROM app_builds') ? rows.builds : rows.operations) ?? []
    ).filter(own);
  };
  return watchRelease({ query } as never, {
    args: undefined,
    result,
    since: SINCE,
    commandId: 'command-1',
    ...over,
  });
}

describe('a release, from its build to the application running', () => {
  it('waits while the build runs, and after it until the release appears', async () => {
    expect(await look({ apps: [app()], builds: [build()] })).toMatchObject({
      state: 'waiting',
      says: 'The build is running. The application starts after it.',
    });
    expect(
      await look({ apps: [app()], builds: [build({ status: 'COMPLETED' })] }),
    ).toMatchObject({ state: 'waiting' });
  });

  it('follows the release of its own build, and not the one of a later push', async () => {
    const operations = [
      deploy({ id: 'op-0', status: 'FAILED', imageRef: 'r/shop:9999999' }),
      deploy({ status: 'COMPLETED', imageRef: 'r/shop:abcdef1' }),
    ];
    expect(
      await look({
        apps: [app({ status: 'running' })],
        builds: [build({ status: 'COMPLETED' })],
        operations,
      }),
    ).toMatchObject({ state: 'succeeded', says: 'It is running.' });
  });

  it('says why the build failed', async () => {
    expect(
      await look({
        apps: [app({ status: 'failed' })],
        builds: [build({ status: 'FAILED', error: 'npm ci failed' })],
      }),
    ).toMatchObject({
      state: 'failed',
      says: 'The build failed: npm ci failed',
    });
  });

  it('believes the application when only it was told that the build failed', async () => {
    const failed = app({ status: 'failed', error: 'GitHub said no' });
    expect(await look({ apps: [failed], builds: [build()] })).toMatchObject({
      state: 'failed',
      says: 'It did not start: GitHub said no',
    });
    expect(
      await look({
        apps: [{ ...failed, buildStartedAt: BEFORE }],
        builds: [build()],
      }),
    ).toMatchObject({ state: 'waiting' });
  });

  it('fails when the release fails, or the application goes away', async () => {
    const operation = {
      operationType: 'deploy_application',
      id: 'op-1',
      status: 'PENDING',
    };
    const args = { params: { id: APP }, query: {}, body: null };
    expect(
      await look(
        {
          apps: [app({ status: 'failed' })],
          operations: [deploy({ status: 'FAILED', error: 'It kept crashing' })],
        },
        operation,
        { args, operationId: 'op-1' },
      ),
    ).toMatchObject({ state: 'failed', says: 'It kept crashing' });
    expect(await look({ apps: [] })).toMatchObject({ state: 'failed' });
    expect(await look({ apps: [app({ status: 'deleting' })] })).toMatchObject({
      state: 'failed',
    });
  });

  it('is over for a repository only when it is over for each application', async () => {
    const units = [
      { applicationId: APP, name: 'api', armed: true },
      { applicationId: OTHER, name: 'web', armed: false, reason: 'no token' },
    ];
    const skipped = [{ unitId: 'docs', reason: 'no start command' }];
    const apps = [app({ name: 'api' }), app({ id: OTHER, name: 'web' })];
    expect(
      await look({ apps, builds: [build()] }, { units, skipped }),
    ).toMatchObject({ state: 'waiting' });
    const ended = await look(
      {
        apps,
        builds: [build({ status: 'COMPLETED' })],
        operations: [deploy({ status: 'COMPLETED', buildId: 'build-1' })],
      },
      { units, skipped },
    );
    expect(ended.state).toBe('failed');
    expect(ended.says).toContain('api: It is running.');
    expect(ended.says).toContain('web: it was created, but it will not start');
    expect(ended.says).toContain('Left out: docs (no start command).');
  });

  it('does not wait for an application that was only created', async () => {
    expect(
      await look({}, { application: { id: APP }, operation: null }),
    ).toMatchObject({
      state: 'succeeded',
      says: 'The application was created. It has not been started.',
    });
  });

  it('does not guess when the answer was lost', async () => {
    expect(await look({}, undefined, { result: undefined })).toMatchObject({
      state: 'uncertain',
    });
  });
});
