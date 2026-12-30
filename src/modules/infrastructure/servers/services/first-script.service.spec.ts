jest.mock('../../../access/services/access.service', () => ({
  AccessService: class {},
}));

import { FIRST_SCRIPT_STARTED } from '../utils/first-script.util';
import { FirstScriptService } from './first-script.service';

class Hurried extends FirstScriptService {
  protected answerLimitMs = 40;
  protected pauseMs = 1;
}

const server = {
  name: 'shop-master',
  host: '192.168.1.50',
  user: 'ubuntu',
  keyId: 'key-1',
  script: '#!/bin/bash\ntrue',
};

const withAnswers = (execCommand: jest.Mock) => {
  const getPrivateKey = jest.fn().mockResolvedValue('private');
  const service = new Hurried(
    { getPrivateKey } as never,
    { execCommand } as never,
  );
  return { service, getPrivateKey };
};

describe('FirstScriptService', () => {
  it('waits for a server that does not answer yet', async () => {
    const run = jest
      .fn()
      .mockRejectedValueOnce(new Error('connection refused'))
      .mockResolvedValueOnce('')
      .mockResolvedValue(`${FIRST_SCRIPT_STARTED}\n`);
    const { service, getPrivateKey } = withAnswers(run);
    await service.start(server);
    expect(run).toHaveBeenCalledTimes(3);
    const [host, user, key, command, , options] = run.mock.calls[2];
    expect([host, user, key, command]).toEqual([
      '192.168.1.50',
      'ubuntu',
      'private',
      'sudo bash',
    ]);
    expect(options.input).toContain('flock');
    expect(getPrivateKey).toHaveBeenCalledWith('system', 'key-1');
  });

  it('says why when the server cannot be reached', async () => {
    const { service } = withAnswers(
      jest.fn().mockRejectedValue(new Error('timed out')),
    );
    await expect(service.start(server)).rejects.toThrow(
      /shop-master at 192\.168\.1\.50 over SSH: timed out.*network this installation can reach/,
    );
  });

  it('does not try without an address or a key', async () => {
    const run = jest.fn();
    const { service } = withAnswers(run);
    for (const lacking of [{ host: undefined }, { keyId: undefined }]) {
      await expect(service.start({ ...server, ...lacking })).rejects.toThrow(
        'has no address or no key',
      );
    }
    expect(run).not.toHaveBeenCalled();
  });
});
