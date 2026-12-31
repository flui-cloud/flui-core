import {
  API_SERVER_NAME,
  kubeconfigAt,
  serverHostOf,
  serverNameOf,
  withServerHost,
} from './kubeconfig-demotion';

const OWN = `apiVersion: v1
clusters:
- cluster:
    certificate-authority-data: Q0E=
    server: https://127.0.0.1:6443
  name: default
kind: Config
`;

describe('the kubeconfig of a server, used from elsewhere', () => {
  it('goes to the public address and checks the certificate by its fixed name', () => {
    expect(kubeconfigAt(OWN, '203.0.113.7')).toBe(
      OWN.replace(
        '    server: https://127.0.0.1:6443\n',
        `    server: https://203.0.113.7:6443\n    tls-server-name: ${API_SERVER_NAME}\n`,
      ),
    );
  });

  it('keeps the name when the address moves', () => {
    const moved = withServerHost(
      kubeconfigAt(OWN, '203.0.113.7'),
      '10.250.0.17',
    );
    expect(serverHostOf(moved)).toBe('10.250.0.17');
    expect(serverNameOf(moved)).toBe(API_SERVER_NAME);
  });

  it('has no name to check by where none was written', () => {
    expect(serverNameOf(OWN)).toBeUndefined();
  });
});
