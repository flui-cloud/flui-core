import { WorkspaceNewsService } from './workspace-news.service';

jest.mock('@kubernetes/client-node', () => ({}));

const chat = (state: string, seen: boolean, at = '2026-12-29T01:00:00.000Z') =>
  ({ id: 'c', agent: 'claude', state, seen, at }) as never;

describe('What the owner of a Workspace hears about a conversation', () => {
  const told = async (before: unknown[], now: unknown[]) => {
    const put = jest.fn();
    await new WorkspaceNewsService({ put } as never).chats(
      {
        id: 'w',
        name: 'Shop',
        ownerUserId: 'a',
        activity: { chats: before },
      } as never,
      now as never,
    );
    return put.mock.calls.map(([n]) => n);
  };

  it('is that it asks, with the way to answer and none of its words', async () => {
    const [note] = await told([], [chat('asking', false)]);
    expect(note).toMatchObject({
      state: 'attention',
      title: 'Claude Code needs an answer',
      body: 'In Shop.',
      link: '/workspaces/w/chats/c',
    });
  });

  it('is told once for each time it stops', async () => {
    const asking = chat('asking', false);
    expect(await told([asking], [asking])).toEqual([]);
    const later = chat('asking', false, '2026-12-29T02:00:00.000Z');
    expect(await told([asking], [later])).toHaveLength(1);
    // Seen when it asked, and left without an answer.
    const [again] = await told([chat('asking', true)], [asking]);
    expect(again.round.getTime()).toBeGreaterThan(Date.now() - 5_000);
  });

  it('is nothing while its owner looks on, or while it works', async () => {
    expect(await told([], [chat('asking', true), chat('idle', true)])).toEqual(
      [],
    );
    expect(await told([], [chat('working', false)])).toEqual([]);
  });

  it('is that it did not finish, when something went wrong', async () => {
    const [note] = await told(
      [],
      [{ ...(chat('idle', false) as object), failed: true }],
    );
    expect(note).toMatchObject({
      state: 'done',
      tone: 'warning',
      title: 'Claude Code did not finish',
    });
  });

  it('is nothing when its owner stopped it', async () => {
    const stopped = { ...(chat('idle', false) as object), stopped: true };
    expect(await told([], [stopped])).toEqual([]);
    const [over] = await told([chat('asking', false)], [stopped]);
    expect(over).toMatchObject({ state: 'done', quiet: true });
  });

  it('is that its Workspace was turned off for safety, on the phone too', async () => {
    const put = jest.fn();
    await new WorkspaceNewsService({ put } as never).notApart({
      id: 'w',
      name: 'Shop',
      ownerUserId: 'a',
    } as never);
    expect(put.mock.calls[0][0]).toMatchObject({
      title: 'Shop was turned off',
      rings: 'problem',
    });
  });

  it('is taken back once it waits no more', async () => {
    const [note] = await told([chat('asking', false)], []);
    expect(note).toMatchObject({
      state: 'done',
      quiet: true,
      onlyIfThere: true,
    });
  });
});
