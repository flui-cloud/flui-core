import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderRcloneS3Secret } from '../../providers/services/rclone-s3-secret.util';
import {
  buildRestoreEnv,
  renderShipperConfig,
} from '../services/mariadb-pitr.util';
import { withRcloneRestoreEnv } from './rebuild-restore.util';

const GOOGLE = 'https://storage.googleapis.com';
const OTHER = 'https://fsn1.your-objectstorage.com';

const destination = (endpoint: string) =>
  ({
    endpoint,
    bucket: 'bkt',
    region: 'r',
    forcePathStyle: true,
    pathPrefix: '',
  }) as any;

describe.each([
  [GOOGLE, 'GCS'],
  [OTHER, 'Other'],
])('rclone against %s', (endpoint, provider) => {
  it('is told the provider by every writer of its configuration', () => {
    const secret = renderRcloneS3Secret({
      name: 'n',
      namespace: 'ns',
      labels: {},
      s3: {
        endpoint,
        bucket: 'bkt',
        region: 'r',
        accessKeyId: 'k',
        secretAccessKey: 's',
      },
    });
    expect((secret.stringData as any).RCLONE_CONFIG_FLUI_PROVIDER).toBe(
      provider,
    );
    expect(
      renderShipperConfig({
        appId: 'a',
        dest: destination(endpoint),
        repositoryPrefix: 'p/',
        accessKey: 'k',
        secretKey: 's',
      }),
    ).toContain(`export RCLONE_CONFIG_FLUI_PROVIDER=${provider}\n`);
    expect(
      withRcloneRestoreEnv([], destination(endpoint), 'k', 's', null),
    ).toContainEqual({
      name: 'RCLONE_CONFIG_FLUI_PROVIDER',
      value: provider,
      secret: false,
    });
  });
});

describe('the provider restore.sh gives rclone', () => {
  const restoreEnv = (endpoint: string) =>
    buildRestoreEnv('app', destination(endpoint), {
      accessKey: 'k',
      secretKey: 's',
    });

  function given(env: Record<string, string>): string {
    const root = mkdtempSync(join(tmpdir(), 'restore-provider-'));
    const rclone = join(root, 'rclone');
    writeFileSync(
      rclone,
      '#!/bin/bash\necho "$RCLONE_CONFIG_FLUI_PROVIDER" > "$SEEN"\nexit 1\n',
    );
    chmodSync(rclone, 0o755);
    const seen = join(root, 'seen');
    spawnSync(
      'bash',
      [join(__dirname, '../../../../images/mariadb-shipper/restore.sh')],
      {
        env: {
          ...env,
          PATH: `${root}:/usr/bin:/bin`,
          SEEN: seen,
          FLUI_MARIADB_DATADIR: join(root, 'data'),
          FLUI_MARIADB_WORK_DIR: join(root, 'work'),
        },
      },
    );
    return spawnSync('cat', [seen], { encoding: 'utf-8' }).stdout.trim();
  }

  it('is GCS for Google', () => {
    expect(given(restoreEnv(GOOGLE))).toBe('GCS');
  });

  it('is not passed elsewhere, and a missing one means Other', () => {
    expect(restoreEnv(OTHER)).not.toHaveProperty('FLUI_MARIADB_S3_PROVIDER');
    expect(given(restoreEnv(OTHER))).toBe('Other');
  });
});
