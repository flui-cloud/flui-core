jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('chalk', () => ({}));
jest.mock('ora', () => jest.fn());

// Once built, the command line has one copy of each library. Here what it
// shares with the API would find another, whose classes are not the same ones.
jest.mock('../../node_modules/@kubernetes/client-node', () => ({}));
jest.mock('../../node_modules/@nestjs/common', () =>
  jest.requireActual('@nestjs/common'),
);
jest.mock('../../node_modules/@nestjs/config', () =>
  jest.requireActual('@nestjs/config'),
);
jest.mock('../../node_modules/@nestjs/core', () =>
  jest.requireActual('@nestjs/core'),
);

import { NestFactory } from '@nestjs/core';
import { CliModule } from './cli.module';

it('gives every service of the command line what it asks for', async () => {
  // A preview resolves everything and creates nothing, so no file is touched.
  await expect(
    NestFactory.createApplicationContext(CliModule, {
      preview: true,
      abortOnError: false,
      logger: false,
    }).catch((error: Error) => {
      throw new Error(error.message.split('\n')[0]);
    }),
  ).resolves.toBeDefined();
});
