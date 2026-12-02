jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { ApplicationDeployService } from './application-deploy.service';
import { ApplicationSourceType } from '../enums/application-source-type.enum';

const postgres = {
  name: 'postgres',
  slug: 'postgres',
  systemProtected: true,
  sourceType: ApplicationSourceType.RAW_MANIFEST,
  labels: { app: 'postgres' },
};
const DIGEST = `sha256:${'a'.repeat(64)}`;

describe('the version a system app may be moved to', () => {
  const service = Object.create(ApplicationDeployService.prototype) as {
    assertImageRefAllowed(app: unknown, ref: string): void;
  };

  it('is read from the tag, not from the digest that follows it', () => {
    expect(() =>
      service.assertImageRefAllowed(postgres, `postgres:15.10.0@${DIGEST}`),
    ).not.toThrow();
  });

  it('still refuses a tag outside the allowed range when a digest follows it', () => {
    expect(() =>
      service.assertImageRefAllowed(postgres, `postgres:16.4.0@${DIGEST}`),
    ).toThrow(/16\.4\.0/);
  });
});
