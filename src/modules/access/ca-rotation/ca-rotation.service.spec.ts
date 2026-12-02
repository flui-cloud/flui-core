jest.mock('@kubernetes/client-node', () => ({}));

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CaRotationService } from './ca-rotation.service';
import { CaRotationState } from './ca-rotation.core';
import { trustVersion } from './ca-trust.core';
import {
  OperationStatus,
  OperationStep,
} from '../../infrastructure/servers/entities/infrastructure-operations.entity';

function keypair(): { pub: string; priv: string } {
  const dir = mkdtempSync(join(tmpdir(), 'flui-ca-spec-'));
  try {
    execFileSync('ssh-keygen', [
      '-q',
      '-t',
      'ed25519',
      '-N',
      '',
      '-f',
      join(dir, 'k'),
    ]);
    return {
      pub: readFileSync(join(dir, 'k.pub'), 'utf8')
        .trim()
        .split(' ')
        .slice(0, 2)
        .join(' '),
      priv: readFileSync(join(dir, 'k'), 'utf8'),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const OLD = keypair();
const NEW = keypair();

describe('rotating the SSH CA', () => {
  const build = (
    opts: {
      rotation?: CaRotationState;
      jobsSucceed?: boolean;
      sshFails?: boolean;
    } = {},
  ) => {
    const calls: string[] = [];
    let row: any = opts.rotation
      ? {
          id: '0f0f0f0f-0000-4000-8000-000000000001',
          status: OperationStatus.IN_PROGRESS,
          metadata: { rotation: opts.rotation },
        }
      : null;
    const operations = {
      findOne: jest.fn(async () => row),
      create: (r: any) => ({
        id: '0f0f0f0f-0000-4000-8000-000000000001',
        ...r,
      }),
      save: jest.fn(async (r: any) => {
        row = r;
        return r;
      }),
    };
    const clusters = {
      find: jest.fn(async () => [
        { id: 'c1', provider: 'hetzner', kubeconfigEncrypted: 'k1' },
        {
          id: 'c2',
          provider: 'byos',
          kubeconfigEncrypted: 'k2',
          metadata: { byos: { host: '203.0.113.7', port: 22, user: 'root' } },
          nodes: [],
        },
      ]),
    };
    const kube = {
      applyManifest: jest.fn(async () => calls.push('apply')),
      listNodes: jest.fn(async () => [{ metadata: { name: 'n1' } }]),
      getKubeClient: () => ({
        batchApi: {
          listNamespacedJob: async () => ({
            items: opts.jobsSucceed
              ? [
                  {
                    metadata: {
                      labels: {
                        'upgrade.cattle.io/node': 'n1',
                        'upgrade.cattle.io/version': trustVersion(
                          row.metadata.rotation.phase === 'trust-new'
                            ? [NEW.pub]
                            : [OLD.pub, NEW.pub],
                        ),
                      },
                    },
                    status: { succeeded: 1 },
                  },
                ]
              : [],
          }),
        },
      }),
      patchSecret: jest.fn(async () => calls.push('secret')),
      restartWorkload: jest.fn(async () => calls.push('restart')),
    };
    const ca = {
      getCAPublicKey: jest.fn(async () => `${OLD.pub} flui-ca-cli`),
      getActiveCA: jest.fn(async () => ({
        publicKey: `${OLD.pub} flui-ca-cli`,
      })),
      registerExternalCA: jest.fn(async () => calls.push('database')),
    };
    const masters = {
      controlMaster: jest.fn(async () => ({
        kubeconfig: 'kc',
        node: 'master-0',
      })),
    };
    const master = {
      replaceSecretValues: jest.fn(async () => {
        calls.push('manifest');
        return ['SSH_CA_PRIVATE_KEY'];
      }),
    };
    const hosts = {
      apply: jest.fn(async (target: { host: string }) => {
        calls.push(`ssh ${target.host}`);
        if (opts.sshFails) throw new Error('connection refused');
        return '[flui-ssh-ca] trusting 2 key(s)';
      }),
    };
    const service = new CaRotationService(
      operations as never,
      clusters as never,
      { decrypt: (v: string) => v } as never,
      kube as never,
      ca as never,
      masters as never,
      master as never,
      hosts as never,
    );
    return {
      service,
      operations,
      kube,
      ca,
      master,
      hosts,
      calls,
      row: () => row,
    };
  };

  const rotation = (over: Partial<CaRotationState>): CaRotationState => ({
    phase: 'trust-both',
    oldPublicKey: OLD.pub,
    newPublicKey: NEW.pub,
    clusters: {},
    ...over,
  });

  afterEach(() => {
    delete process.env.SSH_CA_PRIVATE_KEY;
    delete process.env.SSH_CA_PUBLIC_KEY;
  });

  it('starts by trusting both keys, and refuses a key already in use', async () => {
    const { service, operations } = build();
    await expect(service.start(OLD.pub)).rejects.toThrow('already in use');
    await expect(service.start('not a key')).rejects.toThrow('OpenSSH');
    const op = await service.start(`${NEW.pub} new`);
    expect((op.metadata as any).rotation).toMatchObject({
      phase: 'trust-both',
      oldPublicKey: OLD.pub,
      newPublicKey: NEW.pub,
    });
    expect(op.currentStep).toBe(OperationStep.SSH_CA_TRUST_BOTH);
    expect(operations.save).toHaveBeenCalled();
  });

  it('is ready once every node trusts both, by plan or over SSH', async () => {
    const { service, kube, hosts, row } = build({
      rotation: rotation({}),
      jobsSucceed: true,
    });
    await service.advance(new Date());
    expect(kube.applyManifest).toHaveBeenCalledTimes(1);
    expect(hosts.apply).toHaveBeenCalledWith(
      expect.objectContaining({ host: '203.0.113.7' }),
      expect.stringContaining(NEW.pub),
      '[flui-ssh-ca] trusting',
    );
    const state = row().metadata.rotation as CaRotationState;
    expect(state.clusters.c1).toMatchObject({ done: ['n1'], pending: [] });
    expect(state.clusters.c2).toMatchObject({
      done: ['203.0.113.7'],
      failed: [],
    });
    expect(state.phase).toBe('ready');
  });

  it('waits on a server that does not answer', async () => {
    const { service, row } = build({
      rotation: rotation({}),
      jobsSucceed: true,
      sshFails: true,
    });
    await service.advance(new Date());
    const state = row().metadata.rotation as CaRotationState;
    expect(state.clusters.c2.failed).toEqual(['203.0.113.7']);
    expect(state.phase).toBe('trust-both');
  });

  it('refuses a private key that is not the new CA', async () => {
    const { service, kube } = build({ rotation: rotation({ phase: 'ready' }) });
    await expect(
      service.promote('0f0f0f0f-0000-4000-8000-000000000001', OLD.priv),
    ).rejects.toThrow('does not belong');
    expect(kube.patchSecret).not.toHaveBeenCalled();
  });

  it('refuses to promote before every node trusts the new key', async () => {
    const { service } = build({ rotation: rotation({}) });
    await expect(
      service.promote('0f0f0f0f-0000-4000-8000-000000000001', NEW.priv),
    ).rejects.toThrow('only once every node trusts it');
  });

  it('moves every copy of the CA, then restarts the API', async () => {
    const { service, kube, master, ca, calls, row } = build({
      rotation: rotation({ phase: 'ready' }),
    });
    await service.promote('0f0f0f0f-0000-4000-8000-000000000001', NEW.priv);
    expect(calls).toEqual(['secret', 'manifest', 'database', 'restart']);
    expect(kube.patchSecret).toHaveBeenCalledWith(
      'kc',
      'flui-system',
      'flui-secrets',
      {
        SSH_CA_PRIVATE_KEY: NEW.priv,
        SSH_CA_PUBLIC_KEY: NEW.pub,
        FLUI_CA_PUBLIC_KEY: NEW.pub,
      },
    );
    expect(master.replaceSecretValues).toHaveBeenCalledWith(
      'kc',
      'master-0',
      '00-secrets.yaml',
      expect.objectContaining({
        SSH_CA_PRIVATE_KEY: Buffer.from(NEW.priv).toString('base64'),
      }),
    );
    expect(ca.registerExternalCA).toHaveBeenCalledWith(
      NEW.pub,
      expect.objectContaining({
        replace: true,
        forgetReplacedPrivateKey: true,
      }),
    );
    expect(process.env.SSH_CA_PUBLIC_KEY).toBe(NEW.pub);
    expect(row().metadata.rotation.phase).toBe('promoted');
  });

  it('can be asked again after stopping half-way, without registering the new key twice', async () => {
    const { service, ca, calls, row } = build({
      rotation: rotation({ phase: 'ready' }),
    });
    ca.getActiveCA.mockResolvedValue({ publicKey: `${NEW.pub} cli-ca` });
    await service.promote('0f0f0f0f-0000-4000-8000-000000000001', NEW.priv);
    expect(ca.registerExternalCA).not.toHaveBeenCalled();
    expect(calls).toEqual(['secret', 'manifest', 'restart']);
    expect(row().metadata.rotation.phase).toBe('promoted');
  });

  it('drops the old key once the longest certificate has expired, and finishes', async () => {
    const promotedAt = new Date('2026-12-02T10:00:00Z');
    const { service, row } = build({
      rotation: rotation({
        phase: 'promoted',
        promotedAt: promotedAt.toISOString(),
      }),
      jobsSucceed: true,
    });
    await service.advance(new Date(promotedAt.getTime() + 60_000));
    expect(row().metadata.rotation.phase).toBe('promoted');
    await service.advance(new Date(promotedAt.getTime() + 1_800_000));
    expect(row().metadata.rotation.phase).toBe('trust-new');
    row().metadata.rotation.clusters = {};
    await service.advance(new Date(promotedAt.getTime() + 1_900_000));
    expect(row().metadata.rotation.clusters.c1.version).toBe(
      trustVersion([NEW.pub]),
    );
  });

  it('cancels only before the promotion', async () => {
    const promoted = build({ rotation: rotation({ phase: 'promoted' }) });
    await expect(
      promoted.service.cancel('0f0f0f0f-0000-4000-8000-000000000001'),
    ).rejects.toThrow('already signs');
    const early = build({ rotation: rotation({}) });
    await early.service.cancel('0f0f0f0f-0000-4000-8000-000000000001');
    expect(early.row().metadata.rotation.phase).toBe('cancelled');
  });
});
