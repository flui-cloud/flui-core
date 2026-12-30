import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { SignInsService } from './sign-ins.service';

const me = { userId: 'u1' } as AuthenticatedUser;
const NODE = { id: 'n1', serverName: 'main-worker-1', clusterId: 'c1' };

function build(server: unknown) {
  const loki = {
    streams: jest.fn(async (words: string) => [
      {
        stream: { service: 'sshd' },
        values: words.includes('Accepted')
          ? []
          : [
              [
                '1798600000000000000',
                '{"message":"Invalid user admin from 198.51.100.24 port 40112"}',
              ],
            ],
      },
    ]),
    series: jest.fn().mockResolvedValue([
      {
        metric: {},
        values: [
          [1, '3'],
          [2, '0'],
          [3, '1'],
        ],
      },
    ]),
  };
  const service = new SignInsService(
    loki as never,
    { server: jest.fn().mockResolvedValue(server) } as never,
  );
  return { service, loki };
}

it('says who tried, and on how many days', async () => {
  const { service } = build(NODE);
  expect(await service.on(me, { server: 'n1' })).toMatchObject({
    server: { name: 'main-worker-1' },
    refused: 1,
    refusedThenIn: false,
    addresses: [{ address: '198.51.100.24', times: 1, names: ['admin'] }],
    daysWithRefusals: 2,
    partial: false,
  });
});

it('reads nothing for who may not, or for a server that is not there', async () => {
  const refused = build('refused');
  await expect(refused.service.on(me, { server: 'n1' })).rejects.toThrow(
    ForbiddenException,
  );
  const missing = build(null);
  await expect(missing.service.on(me, { server: 'n1' })).rejects.toThrow(
    NotFoundException,
  );
  expect(refused.loki.streams).not.toHaveBeenCalled();
  expect(missing.loki.streams).not.toHaveBeenCalled();
});
