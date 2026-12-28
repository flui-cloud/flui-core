import { ForbiddenException } from '@nestjs/common';
import { ActionCycleDecl } from './action-cycle.decorator';
import {
  ALWAYS_ASK_ACTIONS,
  PROPOSAL_DECISION,
  PROPOSAL_STATUS,
  argsDigest,
} from './action-cycle.core';
import { buildCycle } from './testing/cycle.harness-spec';

const REMOVE: ActionCycleDecl = {
  action: 'DELETE /applications/:id/install',
  bind: ['id'],
  sentence: 'remove application {id} for good',
  outcome: { watch: 'operations' },
};

function service(opts: {
  concession?: Record<string, unknown>;
  proposal?: Record<string, unknown>;
}) {
  const cycle = buildCycle({
    decls: [REMOVE],
    subjectNames: {
      label: (_action: string, binding?: Record<string, string>) =>
        Promise.resolve(binding ? { ...binding, id: 'flui-managed' } : binding),
    },
  });
  if (opts.concession) cycle.concessions.rows.push(opts.concession);
  if (opts.proposal) cycle.proposals.rows.push(opts.proposal);
  return { svc: cycle.service, saved: cycle.proposals.rows, ...cycle };
}

const attempt = {
  decl: REMOVE,
  ownerUserId: 'u1',
  keyId: 'k1',
  method: 'DELETE',
  path: '/applications/a1/install',
  params: { id: 'a1' },
};

describe('an action a person answers every time', () => {
  it('lists the removal tools and the routes that widen a key', () => {
    expect(ALWAYS_ASK_ACTIONS.has('DELETE /applications/:id/install')).toBe(
      true,
    );
    expect(ALWAYS_ASK_ACTIONS.has('PATCH /auth/api-keys/:id/scopes')).toBe(
      true,
    );
    expect(ALWAYS_ASK_ACTIONS.has('POST /applications/:id/deploy')).toBe(false);
  });

  it('asks again even where an "always" was granted before', async () => {
    const standing = {
      id: 'c1',
      keyId: 'k1',
      ownerUserId: 'u1',
      action: REMOVE.action,
      binding: { id: 'a1' },
      revokedAt: null,
    };
    const { svc, saved, concessions } = service({ concession: standing });
    const looked = jest.spyOn(concessions, 'find');

    await expect(svc.authorize(attempt)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(looked).not.toHaveBeenCalled();
    expect(saved[0]?.offersAlways).toBe(false);
    expect(saved[0]?.sentence).toBe('remove application flui-managed for good');
    expect(saved[0]?.binding).toEqual({ id: 'a1' });
  });

  it('refuses "always" on a request raised before the action joined the list', async () => {
    const { svc } = service({
      proposal: {
        id: 'p1',
        ownerUserId: 'u1',
        action: REMOVE.action,
        status: PROPOSAL_STATUS.PENDING,
        offersAlways: true,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });

    await expect(
      svc.decideProposal('p1', { userId: 'u1' }, PROPOSAL_DECISION.ALWAYS),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('asks an expired question again in today’s words, under the same id', async () => {
    const { svc, saved } = service({
      proposal: {
        id: 'p-old',
        ownerUserId: 'u1',
        keyId: 'k1',
        argsDigest: argsDigest(
          REMOVE.action,
          { id: 'a1' },
          undefined,
          undefined,
        ),
        action: REMOVE.action,
        status: PROPOSAL_STATUS.PENDING,
        sentence: 'remove application a1 for good',
        offersAlways: true,
        expiresAt: new Date(Date.now() - 60_000),
      },
    });

    await expect(svc.authorize(attempt)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(saved[0]?.id).toBe('p-old');
    expect(saved[0]?.sentence).toBe('remove application flui-managed for good');
    expect(saved[0]?.offersAlways).toBe(false);
  });
});
