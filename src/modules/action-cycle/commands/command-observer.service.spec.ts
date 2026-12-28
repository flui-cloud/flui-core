import { AgentCommandEntity } from '../entities/agent-command.entity';
import type { ActionOutcome } from './command-outcome.core';
import { CommandObserverService } from './command-observer.service';
import {
  OUTCOME_WATCHES,
  OutcomeWatchesService,
} from './outcome-watches.service';

const OP = '9f68e8cd-1259-44eb-bcaa-74beeef24ba1';
const command = (over: Partial<AgentCommandEntity> = {}) =>
  ({
    id: 'command-1',
    action: 'POST /things',
    dispatchedAt: new Date(),
    ...over,
  }) as AgentCommandEntity;

function observing(
  outcome: ActionOutcome,
  look: () => Promise<unknown> = () =>
    Promise.resolve({ state: 'waiting', says: 'The build is running.' }),
  operation: object | null = null,
) {
  return new CommandObserverService(
    { findOne: async () => operation } as never,
    {} as never,
    {} as never,
    { get: () => ({ decl: { outcome } }) } as never,
    { look } as never,
  );
}

describe('how a command is followed', () => {
  it('looks at the whole work, even when one operation of it is over', async () => {
    const observer = observing({ watch: 'release' }, undefined, {
      id: OP,
      status: 'COMPLETED',
    });
    await expect(
      observer.observe(command({ operationId: OP }), undefined, {}),
    ).resolves.toMatchObject({ state: 'waiting' });
  });

  it('stops waiting after the time that work takes, without calling it failed', async () => {
    const observer = observing({ watch: 'component' });
    const late = new Date(Date.now() + OUTCOME_WATCHES.component.within + 1000);
    await expect(
      observer.observe(command(), undefined, {}, late),
    ).resolves.toMatchObject({ state: 'uncertain', reason: 'not_reached' });
  });

  it('keeps waiting when it cannot look', async () => {
    const observer = observing({ watch: 'registry' }, () =>
      Promise.reject(new Error('no route to host')),
    );
    await expect(
      observer.observe(command(), undefined, {}),
    ).resolves.toMatchObject({ state: 'waiting' });
  });

  it('reads an answer that says it failed, and does not read one that was lost', async () => {
    const observer = observing({
      read: () => ({ state: 'failed', says: 'One server refused.' }),
    });
    await expect(
      observer.observe(command(), undefined, { nodes: [] }),
    ).resolves.toMatchObject({ state: 'failed', says: 'One server refused.' });
    await expect(
      observer.observe(command(), undefined, undefined),
    ).resolves.toMatchObject({ state: 'uncertain', reason: 'answer_lost' });
  });

  it('knows that a command with an answer was carried out', async () => {
    const observer = observing({ watch: 'release' });
    await expect(
      observer.wasDone(
        command({ resultSealed: 'sealed', operationId: OP }),
        undefined,
      ),
    ).resolves.toEqual({ done: true, operationId: OP });
    await expect(observer.wasDone(command(), undefined)).resolves.toEqual({
      done: undefined,
    });
  });
});

describe('the watches a route can name', () => {
  it('asks the module that owns the state for those the database cannot answer', async () => {
    const seen = { state: 'succeeded', says: 'ok' };
    const get = jest.fn(() => ({ look: async () => seen }));
    const watches = new OutcomeWatchesService({} as never, { get } as never);
    for (const name of ['registry', 'component', 'issuer'] as const) {
      await expect(watches.look(name, {} as never)).resolves.toBe(seen);
    }
    expect(get).toHaveBeenCalledTimes(3);
  });
});
