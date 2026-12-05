jest.mock('@kubernetes/client-node', () => ({}));
import { BadRequestException, ConflictException } from '@nestjs/common';
import { ConfirmedValuesService } from './confirmed-values.service';
import { InstallStateService } from './install-state.service';

const TEMPLATE = [
  'kind: Deployment',
  'metadata: { name: flui-api }',
  'spec: { host: "api.${FLUI_BASE_DOMAIN}", db: "${POSTGRES_PASSWORD}" }',
].join('\n');

function setup(
  opts: { record?: Record<string, string> | null; confirmed?: string[] } = {},
) {
  const data =
    opts.record === null
      ? undefined
      : {
          schema: '1',
          bootstrapRef: '1525ed8',
          'values.json': JSON.stringify(
            opts.record ?? { CLUSTER_NAME: 'control-cluster' },
          ),
          ...(opts.confirmed
            ? { 'confirmed.json': JSON.stringify(opts.confirmed) }
            : {}),
        };
  const kubernetes = {
    readObject: jest.fn(
      (_kc: string, _v: string, kind: string, name: string) => {
        if (kind === 'ConfigMap' && name === 'flui-install-values') {
          return Promise.resolve(
            data
              ? {
                  metadata: {
                    resourceVersion: '7',
                    labels: {
                      'flui.cloud/install-values-source': 'reconstructed',
                    },
                  },
                  data,
                }
              : null,
          );
        }
        return Promise.resolve(null);
      },
    ),
    listCrdResources: jest.fn().mockResolvedValue([
      {
        spec: {
          routes: [{ match: 'Host(`api.panda.1-2-3-4.nip.io`)' }],
        },
      },
    ]),
    mergePatchObject: jest.fn().mockResolvedValue(undefined),
  };
  const state = new InstallStateService(kubernetes as never, {} as never);
  const masters = {
    masterAccess: jest.fn().mockResolvedValue({
      kubeconfig: 'kc',
      node: 'm1',
      kind: 'control',
      cluster: { id: 'ctl', name: 'control-cluster', nodes: [] },
    }),
  };
  const files = {
    releaseFiles: jest.fn().mockResolvedValue({
      files: new Map([
        ['09-flui-api.yaml', { name: '09-flui-api.yaml', template: TEMPLATE }],
      ]),
    }),
    secrets: jest
      .fn()
      .mockResolvedValue(new Map([['POSTGRES_PASSWORD', ['a/b/c']]])),
  };
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const service = new ConfirmedValuesService(
    masters as never,
    state,
    files as never,
    audit as never,
  );
  return { service, kubernetes, audit };
}

describe('ConfirmedValuesService', () => {
  it('shows what it would record beside what the cluster shows, and writes nothing', async () => {
    const { service, kubernetes, audit } = setup();
    const result = await service.confirm({
      FLUI_BASE_DOMAIN: 'panda.1-2-3-4.nip.io',
    });
    expect(result).toMatchObject({
      confirmed: { FLUI_BASE_DOMAIN: 'panda.1-2-3-4.nip.io' },
      refused: {},
      written: false,
    });
    expect(result.seen.FLUI_BASE_DOMAIN).toContain('panda.1-2-3-4.nip.io');
    expect(kubernetes.mergePatchObject).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('records it apart from proven values, and in the audit log', async () => {
    const { service, kubernetes, audit } = setup();
    const result = await service.confirm(
      { FLUI_BASE_DOMAIN: 'panda.1-2-3-4.nip.io' },
      { apply: true },
      { userId: 'u1', email: 'op@example.com', actorKind: 'user' },
    );
    expect(result.written).toBe(true);
    const patch = kubernetes.mergePatchObject.mock.calls[0][1];
    expect(patch.metadata.resourceVersion).toBe('7');
    expect(JSON.parse(patch.data['values.json'])).toEqual({
      CLUSTER_NAME: 'control-cluster',
      FLUI_BASE_DOMAIN: 'panda.1-2-3-4.nip.io',
    });
    expect(JSON.parse(patch.data['confirmed.json'])).toEqual([
      'FLUI_BASE_DOMAIN',
    ]);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'install values confirmed',
        target: {
          clusterId: 'ctl',
          values: 'FLUI_BASE_DOMAIN=panda.1-2-3-4.nip.io',
        },
      }),
    );
  });

  it('records nothing while one value is refused', async () => {
    const { service, kubernetes } = setup();
    const result = await service.confirm(
      { FLUI_BASE_DOMAIN: 'panda.1-2-3-4.nip.io', POSTGRES_PASSWORD: 'x' },
      { apply: true },
    );
    expect(result.refused.POSTGRES_PASSWORD).toMatch(/secret/);
    expect(result.written).toBe(false);
    expect(kubernetes.mergePatchObject).not.toHaveBeenCalled();
  });

  it('never writes over a value a proof recorded, even if asked to', async () => {
    const { service } = setup({
      record: { FLUI_BASE_DOMAIN: 'proven.example.com' },
    });
    const result = await service.confirm(
      { FLUI_BASE_DOMAIN: 'other.example.com' },
      { apply: true },
    );
    expect(result.refused.FLUI_BASE_DOMAIN).toMatch(/already recorded/);
  });

  it('may correct a value confirmed before', async () => {
    const { service, kubernetes } = setup({
      record: { FLUI_BASE_DOMAIN: 'typo.example.com' },
      confirmed: ['FLUI_BASE_DOMAIN'],
    });
    await service.confirm(
      { FLUI_BASE_DOMAIN: 'right.example.com' },
      { apply: true },
    );
    const patch = kubernetes.mergePatchObject.mock.calls[0][1];
    expect(JSON.parse(patch.data['values.json']).FLUI_BASE_DOMAIN).toBe(
      'right.example.com',
    );
  });

  it('asks for a record first on an installation that keeps none', async () => {
    await expect(
      setup({ record: null }).service.confirm({ FLUI_BASE_DOMAIN: 'x.io' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('refuses a record that changed between reading and writing', async () => {
    const { service, kubernetes } = setup();
    kubernetes.mergePatchObject.mockRejectedValueOnce(
      Object.assign(new Error('conflict'), { code: 409 }),
    );
    await expect(
      service.confirm({ FLUI_BASE_DOMAIN: 'x.io' }, { apply: true }),
    ).rejects.toBeInstanceOf(ConflictException);
  });
});
