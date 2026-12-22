jest.mock('@kubernetes/client-node', () => ({}));

import { ConflictException } from '@nestjs/common';
import { OperationStatus } from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import { CaHandoverState } from './ca-handover.core';
import { CaHandoverService } from './ca-handover.service';
import { handoverVersion } from './ca-trust.core';

const LOST = 'ssh-ed25519 AAAAlost';
const OWN = 'ssh-ed25519 AAAAown';
const VERSION = handoverVersion([LOST], [OWN]);

function build(opts: {
  recorded?: string | null;
  sealed?: string | null;
  rotation?: OperationStatus;
  existing?: CaHandoverState;
  spreadTo?: Record<string, unknown>;
}) {
  let row: any = opts.existing
    ? {
        id: 'ho-1',
        status: OperationStatus.IN_PROGRESS,
        metadata: { handover: opts.existing },
      }
    : null;
  const operations = {
    findOne: jest.fn(async () => row),
    create: jest.fn((r: unknown) => r),
    save: jest.fn(async (r: any) => {
      row = { id: 'ho-1', ...r };
      return row;
    }),
  };
  const ca = {
    getCAPublicKey: jest.fn(async () => `${OWN} cli`),
    getCAPrivateKey: jest.fn(async () => 'own-private'),
    getActiveCA: jest.fn(async () =>
      opts.recorded === null
        ? null
        : {
            publicKey: opts.recorded ?? `${LOST} old`,
            encryptedPrivateKey:
              opts.sealed === undefined ? 'sealed-lost' : opts.sealed,
          },
    ),
    registerExternalCA: jest.fn(async () => ({})),
  };
  const keys = { decryptKeyFromString: jest.fn(() => 'lost-private') };
  const rotations = {
    current: jest.fn(async () =>
      opts.rotation ? { status: opts.rotation } : null,
    ),
    spread: jest.fn(
      async () =>
        opts.spreadTo ?? {
          c1: { version: VERSION, done: ['n1'], pending: [], failed: [] },
        },
    ),
  };
  const service = new CaHandoverService(
    operations as never,
    ca as never,
    keys as never,
    rotations as never,
  );
  jest.spyOn(service, 'tick').mockResolvedValue();
  return { service, operations, ca, rotations, row: () => row };
}

describe('CaHandoverService', () => {
  it('has nothing to hand over when the records name the CA this installation signs with', async () => {
    const { service, operations } = build({ recorded: `${OWN} other-comment` });
    await expect(service.start()).resolves.toMatchObject({
      needed: false,
      handover: null,
    });
    expect(operations.save).not.toHaveBeenCalled();
  });

  it('starts from the CA the records name to the one this installation signs with', async () => {
    const { service } = build({});
    const started = await service.start('u1');
    expect(started.needed).toBe(true);
    expect(started.handover?.metadata).toEqual({
      handover: {
        phase: 'retrust',
        lostPublicKey: LOST,
        publicKey: OWN,
        clusters: {},
      },
    });
  });

  it('waits for a rotation under way', async () => {
    const { service } = build({ rotation: OperationStatus.IN_PROGRESS });
    await expect(service.start()).rejects.toBeInstanceOf(ConflictException);
  });

  it('reaches the servers with the lost CA once, then forgets it when every node trusts the new one', async () => {
    const existing: CaHandoverState = {
      phase: 'retrust',
      lostPublicKey: LOST,
      publicKey: OWN,
      clusters: {},
    };
    const { service, rotations, ca, row } = build({ existing });
    await service.advance();
    const [change] = rotations.spread.mock.calls[0] as unknown as [
      { version: string; caPrivateKey?: string; sshScript: () => string },
    ];
    expect(change.version).toBe(VERSION);
    expect(change.caPrivateKey).toBe('lost-private');
    expect(change.sshScript()).toContain(LOST);
    expect(ca.registerExternalCA).toHaveBeenCalledWith(
      `${OWN} cli`,
      expect.objectContaining({
        replace: true,
        forgetReplacedPrivateKey: true,
        privateKey: 'own-private',
      }),
    );
    expect(row().status).toBe(OperationStatus.COMPLETED);
    expect(row().metadata.handover.phase).toBe('done');
  });

  it('keeps going while a cluster cannot be reached, without forgetting the lost CA', async () => {
    const existing: CaHandoverState = {
      phase: 'retrust',
      lostPublicKey: LOST,
      publicKey: OWN,
      clusters: {},
    };
    const { service, ca, row } = build({
      existing,
      sealed: null,
      spreadTo: {
        c1: {
          version: VERSION,
          done: [],
          pending: [],
          failed: ['203.0.113.7'],
        },
      },
    });
    await service.advance();
    expect(ca.registerExternalCA).not.toHaveBeenCalled();
    expect(row().status).toBe(OperationStatus.IN_PROGRESS);
    expect(row().metadata.handover.clusters.c1.failed).toEqual(['203.0.113.7']);
  });
});
