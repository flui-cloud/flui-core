jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));

import { NestFactory } from '@nestjs/core';

const before = { ...process.env };

beforeAll(() => {
  Object.assign(process.env, {
    DB_HOST: '127.0.0.1',
    DB_PORT: '1',
    DB_SYNCHRONIZE: 'false',
    REDIS_HOST: '127.0.0.1',
    REDIS_PORT: '1',
  });
});
afterAll(() => {
  process.env = before;
});

it('gives every service of every module what it asks for, so that the API starts', async () => {
  const { AppModule } = await import('./app.module');
  // A preview resolves everything and creates nothing, so nothing is connected to.
  await expect(
    NestFactory.createApplicationContext(AppModule, {
      preview: true,
      abortOnError: false,
      logger: false,
    }).catch((error: Error) => {
      throw new Error(error.message.split('\n')[0]);
    }),
  ).resolves.toBeDefined();
}, 180_000);
