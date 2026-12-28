jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { DbPitrService } from './db-pitr.service';

const COPY_AT = '2026-12-26T17:48:50.000Z';
const NEWEST = '2026-12-26T18:30:00Z';

function statusOf(engine: Record<string, unknown>) {
  return new DbPitrService(
    null as never,
    {
      findLatestDbArtifactForApp: async () => ({
        id: 'art-1',
        engineRef: 'base-1',
        createdAt: new Date(COPY_AT),
        locations: [],
      }),
    } as never,
    {
      findDbPolicyForApp: async () => ({
        id: 'pol-1',
        engine: 'mariadb',
        enabled: true,
      }),
    } as never,
    null as never,
    {
      forEngine: () => ({
        engine: 'mariadb',
        info: async () => ({
          backupCount: 1,
          oldestRecoverable: null,
          newestRecoverable: null,
        }),
        ...engine,
      }),
    } as never,
    null as never,
  ).status('app-1');
}

describe('DbPitrService.status — what restoring to the latest really brings back', () => {
  it('is the copy itself when nothing after it was saved, with the reason', async () => {
    expect(
      await statusOf({ logShippingProblem: async () => 'too old' }),
    ).toMatchObject({ latestRestoresTo: COPY_AT, warning: 'too old' });
  });

  it('is the last change saved when there is one', async () => {
    expect(
      await statusOf({
        info: async () => ({
          backupCount: 1,
          oldestRecoverable: COPY_AT,
          newestRecoverable: NEWEST,
        }),
        logShippingProblem: async () => null,
      }),
    ).toMatchObject({ latestRestoresTo: NEWEST, warning: null });
  });

  it('says what else is worth a look, after what is wrong', async () => {
    const storageNotice = async () => '90% full';
    expect(await statusOf({ storageNotice })).toMatchObject({
      warning: '90% full',
    });
    expect(
      await statusOf({
        storageNotice,
        logShippingProblem: async () => 'too old',
      }),
    ).toMatchObject({ warning: 'too old' });
  });

  it('is not guessed when the backups could not be read', async () => {
    expect(
      await statusOf({
        info: async () => {
          throw new Error('gone');
        },
      }),
    ).toMatchObject({ latestRestoresTo: null, warning: null, window: null });
  });
});
