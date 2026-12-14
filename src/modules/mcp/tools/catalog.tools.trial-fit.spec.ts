import { CATALOG_TOOLS } from './catalog.tools';
import type { McpToolContext } from './mcp-tool.util';

const CLUSTER = '9d0cd555-0000-4000-8000-000000000001';
const getApp = CATALOG_TOOLS.find((t) => t.name === 'catalog_get_app')!;

const contextFor = (isSandbox: boolean, preview: unknown) => {
  const get = jest.fn(async () => ({ slug: 'gitea', installable: true }));
  const post = jest.fn(async () => {
    if (preview instanceof Error) throw preview;
    return preview;
  });
  const ctx = { isSandbox, api: { get, post } } as unknown as McpToolContext;
  return { ctx, get, post };
};

const run = (ctx: McpToolContext) =>
  getApp.run({ slug: 'gitea', clusterId: CLUSTER }, ctx) as Promise<
    Record<string, unknown>
  >;

describe('catalog_get_app for a free-trial guest', () => {
  it('says an app that does not fit the trial space is not installable, and why', async () => {
    const why =
      'Gitea needs a 10 GiB volume, and a volume in the trial holds at most 8 GiB, so it cannot be installed here.';
    const { ctx, post } = contextFor(true, {
      canDeploy: false,
      reasonMessage: why,
    });

    const detail = await run(ctx);

    expect(post).toHaveBeenCalledWith('/catalog/gitea/capacity-preview', {
      clusterId: CLUSTER,
    });
    expect(detail).toMatchObject({
      installable: false,
      notInstallableReason: 'SANDBOX_DOES_NOT_FIT',
      notInstallableMessage: why,
    });
    expect(getApp.forModel!(detail)).toMatchObject({
      installable: false,
      notInstallableMessage: why,
    });
  });

  it('leaves the detail as it is when the app fits', async () => {
    const { ctx } = contextFor(true, { canDeploy: true });
    expect(await run(ctx)).toEqual({ slug: 'gitea', installable: true });
  });

  it('leaves the detail as it is when the trial space cannot be read', async () => {
    const { ctx } = contextFor(true, new Error('503'));
    expect(await run(ctx)).toEqual({ slug: 'gitea', installable: true });
  });

  it('asks nothing more for someone who is not a guest', async () => {
    const { ctx, post } = contextFor(false, { canDeploy: false });
    expect(await run(ctx)).toEqual({ slug: 'gitea', installable: true });
    expect(post).not.toHaveBeenCalled();
  });
});
