import { overrideKubeconfigServer } from './kubeconfig-server-override';

const kubeconfig = (server: string) =>
  `clusters:\n- cluster:\n    server: ${server}\n  name: default\n`;

describe('a kubeconfig reached through local tunnels', () => {
  it('is left alone without any override', () => {
    expect(
      overrideKubeconfigServer(kubeconfig('https://10.0.0.1:6443'), {}),
    ).toBe(kubeconfig('https://10.0.0.1:6443'));
  });

  it('goes to the one tunnel, every cluster or only the matching one', () => {
    const env = { KUBECONFIG_SERVER_OVERRIDE: 'https://127.0.0.1:16443' };
    expect(
      overrideKubeconfigServer(kubeconfig('https://10.0.0.1:6443'), env),
    ).toBe(kubeconfig('https://127.0.0.1:16443'));
    const scoped = { ...env, KUBECONFIG_SERVER_OVERRIDE_MATCH: '10.0.0.1' };
    expect(
      overrideKubeconfigServer(kubeconfig('https://10.0.0.2:6443'), scoped),
    ).toBe(kubeconfig('https://10.0.0.2:6443'));
  });

  it('sends each cluster to its own tunnel', () => {
    const env = {
      KUBECONFIG_SERVER_OVERRIDES:
        '10.0.0.1=https://127.0.0.1:16443, 10.0.0.2=https://127.0.0.1:26443',
    };
    expect(
      overrideKubeconfigServer(kubeconfig('https://10.0.0.1:6443'), env),
    ).toBe(kubeconfig('https://127.0.0.1:16443'));
    expect(
      overrideKubeconfigServer(kubeconfig('https://10.0.0.2:6443'), env),
    ).toBe(kubeconfig('https://127.0.0.1:26443'));
    expect(
      overrideKubeconfigServer(kubeconfig('https://10.0.0.3:6443'), env),
    ).toBe(kubeconfig('https://10.0.0.3:6443'));
  });
});
