jest.mock('@kubernetes/client-node', () => ({}));
import { load as loadYaml } from 'js-yaml';
import {
  DashboardConfigService,
  WEB_CONFIG_FILE,
  serializeWebConfig,
  withWebConfig,
} from './dashboard-config.service';

const INSTALLED = {
  apiBaseUrl: 'https://api.203-0-113-7.nip.io',
  wsUrl: 'wss://api.203-0-113-7.nip.io',
  authMode: 'oidc',
  oidcIssuer: 'https://auth.203-0-113-7.nip.io',
  oidcClientId: '',
  certificateMode: 'production',
};

const MASTER_FILE = `apiVersion: v1
kind: ConfigMap
metadata:
  name: flui-web-config
  namespace: flui-system
  labels:
    app: flui-web
    flui.cloud/managed: "true"
    flui.cloud/owner-id: "flui-web"
data:
  config.json: |
${serializeWebConfig(INSTALLED)
  .trimEnd()
  .split('\n')
  .map((l) => `    ${l}`)
  .join('\n')}
`;

const MOVED = (c: Record<string, string>) => {
  c.apiBaseUrl = 'https://api.example.com';
  c.wsUrl = 'wss://api.example.com';
  c.oidcIssuer = 'https://auth.example.com';
};

function setup(
  opts: {
    live?: Record<string, string> | null;
    master?: Map<string, { sha: string; content?: string }> | Error;
  } = {},
) {
  const live = opts.live === undefined ? INSTALLED : opts.live;
  const kubernetes = {
    getResource: jest.fn(async () =>
      live
        ? {
            metadata: { name: 'flui-web-config', namespace: 'flui-system' },
            data: {
              'config.json': serializeWebConfig({ ...live, apiUrl: 'old' }),
            },
          }
        : null,
    ),
    patchConfigMapData: jest.fn(async () => undefined),
  };
  const master = {
    read: jest.fn(async () => {
      if (opts.master instanceof Error) throw opts.master;
      return (
        opts.master ??
        new Map([[WEB_CONFIG_FILE, { sha: 'abc', content: MASTER_FILE }]])
      );
    }),
    write: jest.fn(async () => [WEB_CONFIG_FILE]),
  };
  const access = {
    masterAccess: jest.fn(async () => ({
      kubeconfig: 'kc',
      node: 'master-1',
    })),
  };
  const service = new DashboardConfigService(
    kubernetes as never,
    master as never,
    access as never,
  );
  return { service, kubernetes, master, access };
}

describe('withWebConfig', () => {
  it('replaces the configuration and keeps the rest of the file', () => {
    const json = serializeWebConfig({ ...INSTALLED, apiBaseUrl: 'x' });
    const out = withWebConfig(MASTER_FILE, json) as string;
    const doc = loadYaml(out) as {
      metadata: { labels: Record<string, string> };
      data: Record<string, string>;
    };
    expect(doc.data['config.json']).toBe(json);
    expect(doc.metadata.labels).toEqual({
      app: 'flui-web',
      'flui.cloud/managed': 'true',
      'flui.cloud/owner-id': 'flui-web',
    });
  });

  it('says so when the file already carries it, and refuses a file without the ConfigMap', () => {
    expect(withWebConfig(MASTER_FILE, serializeWebConfig(INSTALLED))).toBe(
      'same',
    );
    expect(
      withWebConfig(
        'apiVersion: v1\nkind: Secret\nmetadata:\n  name: x\n',
        '{}',
      ),
    ).toBeNull();
  });
});

describe('DashboardConfigService', () => {
  it('patches the live configuration and rewrites the master file it is recreated from', async () => {
    const { service, kubernetes, master, access } = setup();

    const update = await service.update('kc', 'cluster-1', MOVED);

    const expected = serializeWebConfig({
      ...INSTALLED,
      apiBaseUrl: 'https://api.example.com',
      wsUrl: 'wss://api.example.com',
      oidcIssuer: 'https://auth.example.com',
    });
    expect(kubernetes.patchConfigMapData).toHaveBeenCalledWith(
      'kc',
      'flui-web-config',
      'flui-system',
      { 'config.json': expected },
    );
    expect(access.masterAccess).toHaveBeenCalledWith('cluster-1');
    const [, node, , files] = master.write.mock.calls[0] as unknown as [
      string,
      string,
      string,
      Array<{ name: string; content: string; expectCurrentSha: string }>,
    ];
    expect(node).toBe('master-1');
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({
      name: WEB_CONFIG_FILE,
      expectCurrentSha: 'abc',
    });
    expect(
      (loadYaml(files[0].content) as { data: Record<string, string> }).data[
        'config.json'
      ],
    ).toBe(expected);
    expect(update).toMatchObject({ declared: 'written' });
    expect(update?.config).not.toHaveProperty('apiUrl');
  });

  it('writes nothing to the master when its file already says the same', async () => {
    const { service, master } = setup();
    const update = await service.update('kc', 'cluster-1', () => undefined);
    expect(update?.declared).toBe('already');
    expect(master.write).not.toHaveBeenCalled();
  });

  it('reports a master without the file, and one it cannot reach, while the live change stands', async () => {
    const missing = setup({ master: new Map() });
    expect(
      (await missing.service.update('kc', 'cluster-1', MOVED))?.declared,
    ).toBe('undeclared');

    const unreachable = setup({ master: new Error('job timed out') });
    const update = await unreachable.service.update('kc', 'cluster-1', MOVED);
    expect(update).toMatchObject({
      declared: 'failed',
      reason: 'job timed out',
    });
    expect(unreachable.kubernetes.patchConfigMapData).toHaveBeenCalled();
  });

  it('changes nothing on a cluster without a dashboard configuration', async () => {
    const { service, kubernetes, master } = setup({ live: null });
    expect(await service.update('kc', 'cluster-1', MOVED)).toBeNull();
    expect(kubernetes.patchConfigMapData).not.toHaveBeenCalled();
    expect(master.read).not.toHaveBeenCalled();
  });
});

describe('DashboardConfigService.declareLive', () => {
  const moved = { ...INSTALLED };
  MOVED(moved);

  it('writes the configuration the dashboard runs with into the master file, exactly as it stands', async () => {
    const { service, kubernetes, master } = setup({ live: moved });

    expect(await service.declareLive('kc', 'cluster-1')).toEqual({
      declared: 'written',
    });
    expect(kubernetes.patchConfigMapData).not.toHaveBeenCalled();
    const [, , , files] = master.write.mock.calls[0] as unknown as [
      string,
      string,
      string,
      Array<{ name: string; content: string }>,
    ];
    expect(
      (loadYaml(files[0].content) as { data: Record<string, string> }).data[
        'config.json'
      ],
    ).toBe(serializeWebConfig({ ...moved, apiUrl: 'old' }));
  });

  it('writes nothing when the file already holds it, and has nothing to say without a configuration', async () => {
    const same = setup();
    same.master.read.mockResolvedValue(
      new Map([
        [
          WEB_CONFIG_FILE,
          {
            sha: 'abc',
            content: withWebConfig(
              MASTER_FILE,
              serializeWebConfig({ ...INSTALLED, apiUrl: 'old' }),
            ) as string,
          },
        ],
      ]),
    );
    expect(await same.service.declareLive('kc', 'cluster-1')).toEqual({
      declared: 'already',
    });
    expect(same.master.write).not.toHaveBeenCalled();

    const none = setup({ live: null });
    expect(await none.service.declareLive('kc', 'cluster-1')).toBeNull();
    expect(none.master.read).not.toHaveBeenCalled();
  });
});
