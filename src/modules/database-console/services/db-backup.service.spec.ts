jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { Readable } from 'node:stream';
import { DbBackupService } from './db-backup.service';

it('loads an uploaded MariaDB file as nothing but SQL', async () => {
  const execStream = jest.fn();
  const service = new DbBackupService(
    {
      resolve: async () => ({
        engine: 'mariadb',
        credentials: { user: 'shop', database: 'shop', password: 'pw' },
        target: { clusterId: 'c', namespace: 'n', podLabelSelector: 'a=b' },
      }),
    } as never,
    { getKubeconfig: async () => 'kc' } as never,
    { execStream } as never,
    {} as never,
    {} as never,
  );
  await service.restore({} as never, Readable.from([]));
  const script: string = execStream.mock.calls[0][3].at(-1);
  for (const client of ['mariadb', 'mysql']) {
    expect(script).toContain(
      ` ${client} --binary-mode --local-infile=0 -u'shop'`,
    );
  }
});
