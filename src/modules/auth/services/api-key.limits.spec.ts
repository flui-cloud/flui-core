import { ApiKeyService } from './api-key.service';
import { hashApiKey, storedForm } from '../utils/api-key-hash.util';
import * as sockets from '../utils/key-sockets.util';

function setup(row: Record<string, unknown> | null) {
  const findOne = jest.fn(async () => row && { ...row });
  const save = jest.fn(async (key) => key);
  const transaction = jest.fn((work) =>
    work({ getRepository: () => ({ findOne, save }) }),
  );
  const service = new ApiKeyService({ manager: { transaction } } as never);
  return { service, findOne, save };
}
const row = {
  id: 'k1',
  revoked: false,
  applicationIds: ['a1'],
  projectIds: ['p1'],
  temporaryInstancesOnly: true,
  keyHash: `instances:${hashApiKey('flui_k')}`,
};

describe('changing what a key is limited to', () => {
  it('holds the row, and measures every limit as they will be stored', async () => {
    const { service, findOne, save } = setup(row);
    const check = jest.fn();
    await service.updateLimits('k1', 'u1', { projectIds: null }, check);
    expect(findOne).toHaveBeenCalledWith({
      where: { id: 'k1', userId: 'u1' },
      lock: { mode: 'pessimistic_write' },
    });
    expect(check).toHaveBeenCalledWith({
      applicationIds: ['a1'],
      projectIds: null,
      temporaryInstancesOnly: true,
    });
    expect(save).toHaveBeenCalledWith({ ...row, projectIds: null });
  });

  it('writes nothing when the change is refused', async () => {
    const { service, save } = setup(row);
    const refuse = () => {
      throw new Error('no');
    };
    await expect(
      service.updateLimits('k1', 'u1', { projectIds: null }, refuse),
    ).rejects.toThrow('no');
    expect(save).not.toHaveBeenCalled();
  });

  it.each([null, { ...row, revoked: true }])(
    'finds nothing to change in %j',
    async (found) => {
      const { service, save } = setup(found);
      expect(await service.updateLimits('k1', 'u1', {})).toBeNull();
      expect(save).not.toHaveBeenCalled();
    },
  );
});

/**
 * An older API does not know the limit and would take the key as unlimited, so
 * a limited key is stored where its lookup, the bare digest, never finds it.
 */
describe('how a key limited to temporary instances is stored', () => {
  const bare = hashApiKey('flui_k');
  const plain = { ...row, temporaryInstancesOnly: null, keyHash: bare };

  it('changes with the limit, in the same write', async () => {
    const on = setup(plain);
    await on.service.updateLimits('k1', 'u1', { temporaryInstancesOnly: true });
    expect(on.save).toHaveBeenCalledWith(
      expect.objectContaining({
        temporaryInstancesOnly: true,
        keyHash: `instances:${bare}`,
      }),
    );
    const off = setup(row);
    await off.service.updateLimits('k1', 'u1', {
      temporaryInstancesOnly: false,
    });
    expect(off.save).toHaveBeenCalledWith(
      expect.objectContaining({ temporaryInstancesOnly: null, keyHash: bare }),
    );
  });

  it('is found by the key, and by nothing the row holds', async () => {
    const rows = [row, { ...plain, id: 'k2', keyHash: hashApiKey('flui_p') }];
    const find = async ({
      where,
    }: {
      where: { keyHash: { value: string[] } };
    }) => rows.find((r) => where.keyHash.value.includes(r.keyHash)) ?? null;
    const service = new ApiKeyService({ findOne: find } as never);
    expect((await service.findValid('flui_k'))?.id).toBe('k1');
    expect((await service.findAny('flui_k'))?.id).toBe('k1');
    expect((await service.findValid('flui_p'))?.id).toBe('k2');
    expect(await service.findValid(row.keyHash)).toBeNull();
    expect(await service.findValid(bare)).toBeNull();
  });

  it('opens nothing when the row and its form disagree', async () => {
    for (const found of [
      { ...row, temporaryInstancesOnly: null },
      { ...row, keyHash: bare },
    ]) {
      const service = new ApiKeyService({
        findOne: async () => found,
      } as never);
      expect(await service.findValid('flui_k')).toBeNull();
    }
  });

  it('starts that way on a new key', async () => {
    const save = jest.fn(async (key) => key);
    const service = new ApiKeyService({ save } as never);
    const make = (limited?: boolean) =>
      service.generateApiKey('n', 'u', undefined, [], [], [], limited);
    const limited = await make(true);
    expect(limited.entity.keyHash).toBe(
      `instances:${hashApiKey(limited.plaintext)}`,
    );
    const free = await make();
    expect(free.entity.keyHash).toBe(hashApiKey(free.plaintext));
  });
});

describe('a key that is given a secret for each time it is used', () => {
  const world = (over: object) => {
    const kept = { ...row, keyHash: 'none:x', pausedAt: null, ...over };
    const takes = (hash: { value: string[] } | undefined) =>
      !hash || hash.value.includes(kept.keyHash);
    const service = new ApiKeyService({
      findOne: async ({ where }: { where: Record<string, never> }) => {
        const open = !('pausedAt' in where) || !kept.pausedAt;
        return open && takes(where.keyHash) ? { ...kept } : null;
      },
      update: async (where: Record<string, never>, to: object) => {
        if (!takes(where.keyHash)) return { affected: 0 };
        Object.assign(kept, to);
        return { affected: 1 };
      },
    } as never);
    return { service, kept };
  };

  it.each([[true], [null]])(
    'opens with it, limited to temporary instances or not (%s), and with nothing after',
    async (temporaryInstancesOnly) => {
      const { service } = world({ temporaryInstancesOnly });
      const secret = await service.arm('k1');
      expect(await service.findValid(secret!)).toMatchObject({
        temporaryInstancesOnly,
      });
      expect(await service.findValidById('k1')).not.toBeNull();
      await service.disarm('k1', secret!);
      expect(await service.findValid(secret!)).toBeNull();
      expect(await service.findValidById('k1')).toBeNull();
    },
  );

  it('opens nothing when the limit is set or lifted while it has none', async () => {
    const digest = storedForm('none:x', true);
    for (const kept of [
      { ...row, keyHash: digest, temporaryInstancesOnly: true },
      { ...row, keyHash: 'none:x', temporaryInstancesOnly: null },
    ]) {
      const off = setup(kept);
      await off.service.updateLimits('k1', 'u1', {
        temporaryInstancesOnly: !kept.temporaryInstancesOnly,
      });
      const [[saved]] = off.save.mock.calls as unknown as [[object]];
      for (const found of [kept, saved]) {
        const service = new ApiKeyService({
          findOne: async () => found,
        } as never);
        expect(await service.findValidById('k1')).toBeNull();
      }
    }
  });

  it('is not taken back by the secret of an earlier time', async () => {
    const { service } = world({});
    const first = await service.arm('k1');
    const second = await service.arm('k1');
    await service.disarm('k1', first!);
    expect(await service.findValid(second!)).not.toBeNull();
  });

  it('gets none while what uses it is suspended', async () => {
    const { service } = world({ pausedAt: new Date() });
    expect(await service.arm('k1')).toBeNull();
  });
});

describe('the connections a key holds open', () => {
  let close: jest.SpyInstance;
  beforeEach(() => {
    close = jest.spyOn(sockets, 'closeSocketsOfKey').mockReturnValue(undefined);
  });
  afterEach(() => close.mockRestore());

  it('close when it is limited further, not when a limit is lifted', async () => {
    const free = {
      ...row,
      temporaryInstancesOnly: null,
      projectIds: null,
      applicationIds: null,
    };
    await setup(free).service.updateLimits('k1', 'u1', { projectIds: ['p1'] });
    expect(close).toHaveBeenCalledWith('k1');
    close.mockClear();
    await setup(row).service.updateLimits('k1', 'u1', {
      temporaryInstancesOnly: false,
    });
    expect(close).not.toHaveBeenCalled();
  });

  it('close when it is revoked, and when it loses a scope', async () => {
    const update = jest.fn(async () => ({ affected: 1 }));
    const service = new ApiKeyService({ update } as never);
    await service.revokeById('k1', 'u1');
    expect(close).toHaveBeenCalledWith('k1');
    close.mockClear();

    const scoped = { ...row, scopes: ['mcp:app:read', 'mcp:app:write'] };
    const keys = new ApiKeyService({
      findOne: async () => ({ ...scoped }),
      update,
    } as never);
    await keys.updateScopes('k1', 'u1', ['mcp:app:read', 'mcp:app:write']);
    expect(close).not.toHaveBeenCalled();
    await keys.updateScopes('k1', 'u1', ['mcp:app:read']);
    expect(close).toHaveBeenCalledWith('k1');
  });
});
