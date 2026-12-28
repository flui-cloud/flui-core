jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { shaOf } from '../../preview-builds/testing/fake-github';
import { SHOP, previewsWorld } from '../testing/previews-world';
import { PreviewVersionsService } from './preview-versions.service';
import { previewKey } from './stack-previews.core';

const world = () => {
  const w = previewsWorld(null);
  w.github.shop.open(1, ['api/main.ts']);
  w.github.site.open(5, ['index.html']);
  const versions = new PreviewVersionsService(
    w.apps as never,
    w.builds,
    w.pullRequests,
    w.copies,
  );
  const built = async (applicationId: string, ref: string) => {
    await w.builds.request({ applicationId, from: 'pull_request', ref });
    await w.builtNow();
  };
  return { ...w, versions, built };
};
const pull = (component: string, ref: string) => ({
  component,
  from: 'pull_request' as const,
  ref,
});

describe('a person who asks for a pull request', () => {
  it('gets the image Flui built, and never one they name', async () => {
    const w = world();
    const smuggled = {
      ...pull('api', '#1'),
      commit: 'f'.repeat(40),
      image: { ref: 'evil.test/x@sha256:0', digest: 'sha256:0' },
    };
    const [before] = (await w.versions.of(SHOP, [smuggled])).versions;
    expect(before).toEqual(pull('api', '1'));
    await w.built('api', '1');
    const { versions, originKey, pullRequest } = await w.versions.of(SHOP, [
      smuggled,
    ]);
    expect(versions[0]).toMatchObject({
      commit: shaOf('1-1'),
      image: {
        ref: expect.stringMatching(/^registry\.example\.test\/apps\/api/),
      },
    });
    expect(originKey).toBe(previewKey('42', 1));
    expect(pullRequest).toEqual({ repository: 'acme/shop', number: 1 });
    const [plain] = (
      await w.versions.of(SHOP, [{ ...smuggled, from: 'commit' }])
    ).versions;
    expect(plain).toEqual({ component: 'api', from: 'commit', ref: '#1' });
  });

  it('may add one of another repository, which stays at the commit it has', async () => {
    const w = world();
    await w.built('api', '1');
    await w.built('site', '5');
    const found = await w.versions.of(SHOP, [
      pull('api', '1'),
      pull('site', '5'),
    ]);
    expect(found.originKey).toBe(previewKey('42', 1));
    expect(found.versions.map((v) => v.commit)).toEqual([
      shaOf('1-1'),
      shaOf('5-1'),
    ]);
  });

  it('gets what the commit sets for previews, as Flui would by itself', async () => {
    const w = world();
    w.says('api', { LOG_LEVEL: 'debug', PREVIEW_MODE: '1' });
    await w.built('api', '1');
    const asked = [pull('api', '1')];
    expect(await w.versions.ofNew(SHOP, asked)).toMatchObject({
      originKey: previewKey('42', 1),
      answers: {
        api: {
          LOG_LEVEL: { use: 'value', value: 'debug' },
          PREVIEW_MODE: { use: 'value', value: '1', adds: true },
        },
      },
      notes: [],
    });
    w.says('api', {}, { text: 'nothing: [' });
    expect(await w.versions.ofNew(SHOP, asked)).toMatchObject({
      answers: {},
      notes: [expect.stringMatching(/not valid at this commit/)],
    });
    w.github.shop.fails.set('git.getTree', 500);
    await expect(w.versions.ofNew(SHOP, asked)).rejects.toMatchObject({
      response: { code: 'PREVIEW_GITHUB_SILENT' },
    });
  });

  it('is refused a closed one, one of a fork, and a key Flui gives', async () => {
    const w = world();
    const refused = (asked: Promise<unknown>) =>
      asked.then(
        () => null,
        (e) => [e.getStatus(), e.getResponse().code],
      );
    w.github.shop.close(1);
    w.github.shop.open(2, ['api/a.ts'], { fork: true });
    expect(await refused(w.versions.of(SHOP, [pull('api', '1')]))).toEqual([
      409,
      'PREVIEW_PULL_REQUEST_CLOSED',
    ]);
    expect((await refused(w.versions.of(SHOP, [pull('api', '2')])))[0]).toBe(
      409,
    );
    for (const [asked, key] of [
      [undefined, previewKey('42', 1)],
      [[pull('api', '1')], 'mine'],
    ] as const) {
      expect((await refused(w.versions.of(SHOP, asked as never, key)))[0]).toBe(
        400,
      );
    }
    w.github.shop.down = true;
    expect(await refused(w.versions.of(SHOP, [pull('api', '1')]))).toEqual([
      503,
      'PREVIEW_GITHUB_SILENT',
    ]);
  });

  it('changes nothing when none is asked for', async () => {
    const w = world();
    expect(await w.versions.of(SHOP, undefined, 'job-1')).toEqual({
      versions: undefined,
      originKey: 'job-1',
    });
    expect(w.github.shop.asked).toEqual([]);
  });
});
