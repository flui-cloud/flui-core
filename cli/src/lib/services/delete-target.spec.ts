import { CliAppService } from './cli-app.service';

const part = (id: string, name: string) => ({
  id,
  name,
  slug: `${name}-x1`,
  status: 'running',
});
const group = <T extends object>(
  id: string,
  type: string,
  name: string,
  more: T,
) => ({
  id,
  type,
  name,
  slug: name.toLowerCase(),
  status: 'running',
  ...more,
});
const WIKI = group('i1', 'composed', 'Wiki', {
  catalogInstallId: 'i1',
  components: [part('a2', 'wiki-app'), part('a3', 'wiki-db')],
});
const WEB = group('a1', 'standalone', 'web', {
  components: [part('a1', 'web')],
});
const SHOP = group('stack-1', 'composed', 'Shop', {
  stackId: 'stack-1',
  components: [part('a1', 'web'), ...WIKI.components],
});

/** What the API answers: saved stacks only to who asks for them. */
function service() {
  const get = jest.fn(async (path: string) =>
    path.endsWith('?stacks=true') ? [SHOP] : [WIKI, WEB],
  );
  return { get, app: new CliAppService({ get } as never, 'c1') };
}

describe('what `flui app delete` would remove', () => {
  it('never takes a saved stack for an install', async () => {
    const { app } = service();
    const refusal = app.resolveDeleteTarget('shop');
    await expect(refusal).rejects.toThrow('is a stack, not an application');
    await expect(refusal).rejects.toThrow('nothing was deleted');
    await expect(refusal).rejects.toThrow('flui stack dissolve shop');
  });

  it.each([
    ['web', { kind: 'standalone', appId: 'a1' }],
    ['wiki', { kind: 'composed', catalogInstallId: 'i1' }],
    ['wiki-db', { kind: 'composed', catalogInstallId: 'i1', name: 'Wiki' }],
  ])('finds %s as it is, in a stack or not', async (name, target) => {
    const { app, get } = service();
    expect(await app.resolveDeleteTarget(name)).toMatchObject(target);
    expect(get.mock.calls).toEqual([['/clusters/c1/applications/grouped']]);
  });

  it('still says when there is no such application', async () => {
    await expect(service().app.resolveDeleteTarget('nope')).rejects.toThrow(
      'App "nope" not found in cluster.',
    );
  });
});

describe('an application of a temporary instance', () => {
  const app = (id: string, more = {}) => ({ ...part(id, 'web'), ...more });
  const get = jest.fn(async (path: string) => [
    app('a1'),
    ...(path.endsWith('?instances=true')
      ? [app('a9', { slug: 'web-k3x9q2', stackInstanceId: 'i1' })]
      : []),
  ]);
  const service = new CliAppService({ get } as never, 'c1');

  it('is found by its short name, never by the name it shares with the original', async () => {
    expect((await service.getAppByName('web-k3x9q2')).id).toBe('a9');
    expect((await service.getAppByName('web')).id).toBe('a1');
  });

  it('is listed only when asked for', async () => {
    expect((await service.listInstanceApps()).map((a) => a.id)).toEqual(['a9']);
    get.mockClear();
    await service.listApps();
    expect(get).toHaveBeenCalledWith('/clusters/c1/applications');
  });
});
