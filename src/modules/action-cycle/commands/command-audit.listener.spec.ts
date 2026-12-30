import { ActionCycleEvents } from './action-cycle.events';
import { CommandAuditListener } from './command-audit.listener';

const proposal = {
  id: 'request-1',
  target: { type: 'application', id: 'app-1' },
  requester: { kind: 'agent', keyId: 'key-1' },
};

async function recorded(status: string, reason?: string, dataAccess = false) {
  const events = new ActionCycleEvents();
  const record = jest.fn(async () => undefined);
  new CommandAuditListener(
    events,
    { record } as never,
    {
      auditOf: () => ({ permission: 'app:deploy', dataAccess }),
    } as never,
  ).onModuleInit();
  events.emit({
    what: 'command',
    proposal,
    command: {
      id: 'command-1',
      ownerUserId: 'user-1',
      keyId: 'key-1',
      action: 'POST /applications/:appId/restart',
      status,
      reason,
    },
  } as never);
  await new Promise((r) => setImmediate(r));
  return record.mock.calls as unknown as [Record<string, unknown>][];
}

describe('the audit of a command', () => {
  it.each([
    ['SUCCEEDED', undefined, 'ok', 'succeeded'],
    ['FAILED', 'NOT_READY', 'failed', 'failed: NOT_READY'],
    ['UNCERTAIN', 'INTERRUPTED', 'failed', 'uncertain: INTERRUPTED'],
    ['BLOCKED', 'KEY_REVOKED', 'refused', 'blocked: KEY_REVOKED'],
  ])(
    'writes %s once, against who asked',
    async (status, reason, outcome, result) => {
      const calls = await recorded(status, reason);
      expect(calls).toHaveLength(1);
      expect(calls[0][0]).toMatchObject({
        userId: 'user-1',
        actorKind: 'agent',
        actorKeyId: 'key-1',
        outcome,
        target: {
          application: 'app-1',
          request: 'request-1',
          command: 'command-1',
          result,
        },
      });
    },
  );

  it('says what it took, and that it read data', async () => {
    const [[entry]] = await recorded('SUCCEEDED', undefined, true);
    expect(entry).toMatchObject({ permission: 'app:deploy', dataAccess: true });
  });

  it.each(['AUTHORIZED', 'RUNNING', 'OBSERVING'])(
    'does not write %s, which is not an outcome',
    async (status) => expect(await recorded(status)).toHaveLength(0),
  );
});
