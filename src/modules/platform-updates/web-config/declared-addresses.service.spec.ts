jest.mock('@kubernetes/client-node', () => ({}));
import { DeclaredAddressesService } from './declared-addresses.service';

const SERVED = {
  API_BASE_URL: 'https://api.example.com',
  WEBHOOK_BASE_URL: 'https://api.example.com',
  FRONTEND_URL: 'https://dashboard.example.com',
  OIDC_ISSUER: 'https://auth.example.com',
  DB_PASSWORD: 'not-an-address',
};

function setup(
  opts: {
    secrets?: Record<string, string> | null | Error;
    web?: { declared: string; reason?: string } | null | Error;
    api?: { declared: boolean; reason?: string };
  } = {},
) {
  const kubernetes = {
    readSecretData: jest.fn(async () => {
      if (opts.secrets instanceof Error) throw opts.secrets;
      return opts.secrets === undefined ? SERVED : opts.secrets;
    }),
  };
  const masters = {
    masterAccess: jest.fn(async () => ({ kubeconfig: 'kc', node: 'm1' })),
  };
  const dashboardConfig = {
    declareLive: jest.fn(async () => {
      if (opts.web instanceof Error) throw opts.web;
      return opts.web === undefined ? { declared: 'written' } : opts.web;
    }),
  };
  const platformAddresses = {
    declare: jest.fn(async () => opts.api ?? { declared: true }),
  };
  const service = new DeclaredAddressesService(
    kubernetes as never,
    masters as never,
    dashboardConfig as never,
    platformAddresses as never,
  );
  return { service, kubernetes, masters, dashboardConfig, platformAddresses };
}

describe('DeclaredAddressesService', () => {
  it('writes what the dashboard and the API serve now into the master files', async () => {
    const { service, kubernetes, dashboardConfig, platformAddresses } = setup();

    expect(await service.pin('ctl')).toEqual({ pinned: true });
    expect(kubernetes.readSecretData).toHaveBeenCalledWith(
      'kc',
      'flui-secrets',
      'flui-system',
    );
    expect(dashboardConfig.declareLive).toHaveBeenCalledWith('kc', 'ctl');
    expect(platformAddresses.declare).toHaveBeenCalledWith('ctl', {
      API_BASE_URL: 'https://api.example.com',
      WEBHOOK_BASE_URL: 'https://api.example.com',
      FRONTEND_URL: 'https://dashboard.example.com',
      OIDC_ISSUER: 'https://auth.example.com',
    });
  });

  it('leaves out an address the cluster does not carry, and writes no secrets file for none', async () => {
    const local = setup({
      secrets: { ...SERVED, OIDC_ISSUER: '' },
      web: null,
    });
    expect(await local.service.pin('ctl')).toEqual({ pinned: true });
    expect(local.platformAddresses.declare).toHaveBeenCalledWith(
      'ctl',
      expect.not.objectContaining({ OIDC_ISSUER: expect.anything() }),
    );

    const bare = setup({ secrets: null });
    expect(await bare.service.pin('ctl')).toEqual({ pinned: true });
    expect(bare.platformAddresses.declare).not.toHaveBeenCalled();
  });

  it('accepts a dashboard file that already agrees, or a master that has none', async () => {
    for (const declared of ['already', 'undeclared']) {
      expect(await setup({ web: { declared } }).service.pin('ctl')).toEqual({
        pinned: true,
      });
    }
  });

  it('names the file that still holds the old addresses, and never throws', async () => {
    const web = setup({ web: { declared: 'failed', reason: 'lock held' } });
    expect(await web.service.pin('ctl')).toEqual({
      pinned: false,
      reason: '12-flui-web-config.yaml: lock held',
    });
    expect(web.platformAddresses.declare).not.toHaveBeenCalled();

    expect(
      await setup({ web: new Error('job timed out') }).service.pin('ctl'),
    ).toEqual({
      pinned: false,
      reason: '12-flui-web-config.yaml: job timed out',
    });

    expect(
      await setup({
        api: { declared: false, reason: 'does not carry FRONTEND_URL' },
      }).service.pin('ctl'),
    ).toEqual({
      pinned: false,
      reason: '00-secrets.yaml: does not carry FRONTEND_URL',
    });

    expect(
      await setup({ secrets: new Error('connect ETIMEDOUT') }).service.pin(
        'ctl',
      ),
    ).toEqual({
      pinned: false,
      reason:
        "the cluster's configuration could not be read: connect ETIMEDOUT",
    });
  });
});
