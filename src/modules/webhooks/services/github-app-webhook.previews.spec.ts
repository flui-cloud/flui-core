jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { createHmac } from 'node:crypto';
import { UnauthorizedException } from '@nestjs/common';
import { previewsWorld } from '../../stacks/testing/previews-world';
import { WebhooksController } from '../webhooks.controller';
import { GitHubAppWebhookService } from './github-app-webhook.service';

const SECRET = 'the secret of the app';

const world = () => {
  const w = previewsWorld({
    create: true,
    update: true,
    remove: true,
    recreate: true,
  });
  const heard = jest.spyOn(w.rounds, 'heard');
  const service = new GitHubAppWebhookService(
    { getAppWebhookSecret: async () => SECRET } as never,
    {} as never,
    w.rounds,
  );
  const controller = new WebhooksController({} as never, service, {} as never);
  const send = async (
    action: string,
    { id = 42, number = 1, signature }: Record<string, any> = {},
  ) => {
    const payload = {
      action,
      number,
      pull_request: { number, state: 'open', head: { sha: 'x' } },
      repository: { id, full_name: 'acme/shop' },
      installation: { id: 99 },
    };
    const rawBody = Buffer.from(JSON.stringify(payload));
    // eslint-disable-next-line sonarjs/hardcoded-secret-signatures -- the secret of the test
    const signed = `sha256=${createHmac('sha256', SECRET).update(rawBody).digest('hex')}`;
    const answer = await controller.handleGitHubApp(
      'pull_request',
      signature === undefined ? signed : signature,
      { rawBody } as never,
      payload,
    );
    await Promise.allSettled(heard.mock.results.map((r) => r.value));
    return answer;
  };
  return { ...w, heard, send };
};

describe('an event about a pull request', () => {
  it.each([
    ['of another secret', `sha256=${'0'.repeat(64)}`],
    ['of another length', 'sha256=0'],
    ['that is empty', ''],
    ['that is missing', null],
  ])(
    'with a signature %s is refused and heard by nobody',
    async (_, signature) => {
      const w = world();
      w.github.shop.open(1, ['api/main.ts']);
      await expect(w.send('opened', { signature })).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
      expect([w.heard.mock.calls, w.github.shop.asked]).toEqual([[], []]);
    },
  );

  it('come twice starts one build, and does not wait for a round', async () => {
    const w = world();
    w.github.shop.open(1, ['api/main.ts']);
    expect(await w.send('opened')).toEqual({ received: true });
    await w.send('opened');
    expect(w.github.shop.runs).toHaveLength(1);
  });

  it('out of order is no more than a reason to look', async () => {
    const w = world();
    w.github.shop.open(1, ['api/main.ts']);
    await w.send('opened');
    await w.builtNow();
    w.settled();
    w.github.shop.close(1);
    await w.send('closed');
    await w.send('synchronize');
    await w.send('opened');
    expect([w.live(), w.removed.length]).toEqual([[], 1]);
    // "closed" of before, when it is open again.
    w.github.shop.reopen(1);
    await w.send('reopened');
    await w.builtNow();
    await w.send('closed');
    expect(w.live()).toHaveLength(1);
  });

  it('of a repository nobody set up asks GitHub nothing', async () => {
    const w = world();
    expect(await w.send('opened', { id: 777 })).toEqual({ received: true });
    expect(w.github.shop.asked).toEqual([]);
  });

  it('is answered well even when what follows fails', async () => {
    const w = world();
    w.heard.mockRejectedValueOnce(new Error('the database is away'));
    expect(await w.send('opened')).toEqual({ received: true });
  });
});
