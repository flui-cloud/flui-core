jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: jest.fn() }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));

import { BadRequestException } from '@nestjs/common';
import { WebhooksService } from './webhooks.service';
import type { ReportedBuild } from '../applications/utils/github-build-rows';
import { ApplicationStatus } from '../applications/enums/application-status.enum';

const TOKEN = 'b6f0a2de-1f0a-4a7a-9a5f-0f2c5a9d1e77';
const HOST = 'api.example.test';
const MINE = '11111111-1111-4111-8111-111111111111';
const THEIRS = '22222222-2222-4222-8222-222222222222';

function build(imageRegistryHost: string | null) {
  const reported: ReportedBuild[] = [];
  const service = new WebhooksService(
    {
      findOne: async () => ({
        id: MINE,
        webhookToken: TOKEN,
        status: ApplicationStatus.AWAITING_BUILD,
        imageRegistryHost,
      }),
    } as never,
    {
      handleReportedBuild: async (_app: unknown, build: ReportedBuild) => {
        reported.push(build);
      },
    } as never,
    { host: () => HOST } as never,
  );
  const post = (imageRef: string, more: object = {}) =>
    service.handleGitHubActionsWebhook(TOKEN, {
      appId: MINE,
      imageRef,
      commitSha: 'abc',
      branch: 'main',
      status: 'success',
      ...more,
    } as never);
  return { post, reported, images: () => reported.map((b) => b.imageRef) };
}

describe('the image a build reports, on the instance’s own registry', () => {
  it('passes on the application’s own image', async () => {
    const { post, images } = build(HOST);
    await post(`${HOST}/apps/${MINE}:abc1234`);
    expect(images()).toEqual([`${HOST}/apps/${MINE}:abc1234`]);
  });

  it('refuses another application’s image, though the token is valid', async () => {
    const { post, images } = build(HOST);
    await expect(post(`${HOST}/apps/${THEIRS}:abc1234`)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(images()).toEqual([]);
  });

  it('refuses an image from elsewhere for an application set up for the registry', async () => {
    const { post } = build(HOST);
    await expect(post('docker.io/library/nginx:1')).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('refuses another application’s registry image even for a GHCR application', async () => {
    const { post, images } = build(null);
    await expect(post(`${HOST}/apps/${THEIRS}:abc1234`)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await post('ghcr.io/someone/their-app:abc1234');
    expect(images()).toEqual(['ghcr.io/someone/their-app:abc1234']);
  });
});

describe('what a workflow says about its build', () => {
  const IMAGE = `${HOST}/apps/${MINE}:abc1234`;
  const DIGEST = `sha256:${'0a'.repeat(32)}`;

  it('is passed on with the run, the kind of ref and the digest', async () => {
    const { post, reported } = build(HOST);
    await post(IMAGE, { runId: '901', refType: 'tag', imageDigest: DIGEST });
    expect(reported[0]).toMatchObject({
      runId: '901',
      refType: 'tag',
      imageDigest: DIGEST,
    });
  });

  it('is accepted from a workflow that sends none of them', async () => {
    const { post, reported } = build(HOST);
    await post(IMAGE);
    expect(reported[0]).toMatchObject({
      outcome: 'success',
      runId: null,
      refType: null,
      imageDigest: null,
    });
  });

  it('loses the parts that are not what they should be', async () => {
    const { post, reported } = build(HOST);
    await post(IMAGE, { runId: '9; x', refType: 'other', imageDigest: '' });
    expect(reported[0]).toMatchObject({
      runId: null,
      refType: null,
      imageDigest: null,
    });
  });
});
