import { InboxReachService } from './inbox-reach.service';

const item = (over: Record<string, unknown> = {}) =>
  ({ kind: 'alert', applicationId: null, needs: null, ...over }) as never;

function build(access: Record<string, unknown>, readable: string[] = []) {
  return new InboxReachService(
    {
      resolveAccess: async () => ({
        isAdmin: false,
        isSandbox: false,
        globalPermissions: new Set<string>(),
        ...access,
      }),
    } as never,
    {
      filterReadable: async (_: unknown, apps: Array<{ id: string }>) =>
        apps.filter((a) => readable.includes(a.id)),
    } as never,
    {
      findByIdsLite: async (ids: string[]) =>
        ids.filter((id) => id !== 'gone').map((id) => ({ id })),
    } as never,
  );
}
const user = { userId: 'u1' } as never;
const count = async (
  reach: InboxReachService,
  items: never[],
  who: unknown = user,
) => (await reach.readableBy(who as never, items)).length;

describe('what a person may still read in their Inbox', () => {
  it('asks again for the application on every listing', async () => {
    const about = [item({ applicationId: 'a' })];
    expect(await count(build({}, ['a']), about)).toBe(1);
    expect(await count(build({}, []), about)).toBe(0);
  });

  it('keeps of a deleted application only what the person did there', async () => {
    expect(await count(build({}), [item({ applicationId: 'gone' })])).toBe(0);
    expect(
      await count(build({}), [
        item({ applicationId: 'gone', kind: 'operation' }),
      ]),
    ).toBe(1);
  });

  it('shows installation news only while the permission is held', async () => {
    const node = [item({ needs: ['cluster:manage'] })];
    const holds = { globalPermissions: new Set(['cluster:manage']) };
    expect(await count(build(holds), node)).toBe(1);
    expect(await count(build({}), node)).toBe(0);
    expect(await count(build({ ...holds, isSandbox: true }), node)).toBe(0);
    expect(await count(build(holds), [item({ needs: [] })])).toBe(0);
    expect(await count(build({ isAdmin: true }), [item({ needs: [] })])).toBe(
      1,
    );
  });

  it('gives a key limited to some applications nothing about the rest', async () => {
    const limited = { userId: 'u1', applicationIds: ['a'] };
    expect(
      await count(
        build({}, ['a']),
        [item(), item({ applicationId: 'a' })],
        limited,
      ),
    ).toBe(1);
  });
});
