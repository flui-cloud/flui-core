jest.mock('@kubernetes/client-node', () => ({}));

import { localForwardSpec } from './cli-ssh.service';

describe('local forward', () => {
  it('binds only the address it is given, so another program on it cannot be shadowed', () => {
    expect(
      localForwardSpec({
        localPort: 55433,
        remotePort: 55432,
        bindAddress: '127.0.0.1',
      }),
    ).toBe('127.0.0.1:55433:127.0.0.1:55432');
  });

  it('keeps the ssh default when no address is given', () => {
    expect(
      localForwardSpec({
        localPort: 6443,
        remotePort: 6443,
        remoteHost: '10.0.0.2',
      }),
    ).toBe('6443:10.0.0.2:6443');
  });
});
