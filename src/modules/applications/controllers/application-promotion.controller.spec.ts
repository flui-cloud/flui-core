jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('libsodium-wrappers', () => ({ ready: Promise.resolve() }));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));

import { GUARDS_METADATA } from '@nestjs/common/constants';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import {
  ACTION_CYCLE_KEY,
  ActionCycleDecl,
} from '../../action-cycle/action-cycle.decorator';
import { INSTANCE_KEY_ROUTES } from '../../iam/constants/instance-key-routes';
import { PromoteApplicationDto } from '../dto/application-promotion.dto';
import { APP_ACTION_KEY, AppAccessGuard } from '../guards/app-access.guard';
import { ApplicationPromotionController } from './application-promotion.controller';

const { preview, promote } = ApplicationPromotionController.prototype;
const cycle: ActionCycleDecl = Reflect.getMetadata(ACTION_CYCLE_KEY, promote);

describe('the promotion routes', () => {
  it('ask for the release of the destination, and only to read for the preview', () => {
    expect(
      Reflect.getMetadata(GUARDS_METADATA, ApplicationPromotionController),
    ).toEqual([AppAccessGuard]);
    expect(Reflect.getMetadata(APP_ACTION_KEY, promote)).toBe('app:deploy');
    expect(Reflect.getMetadata(APP_ACTION_KEY, preview)).toBeUndefined();
  });

  it('make an agent ask, for this source and this destination', () => {
    expect(cycle.bind).toEqual(['id', 'sourceId']);
    expect(Reflect.getMetadata(ACTION_CYCLE_KEY, preview)).toBeUndefined();
  });

  it('make it ask every time about an image nobody can vouch for', () => {
    expect(cycle.everyTime?.asks({ revisionNumber: 7 })).toBe(false);
    expect(cycle.everyTime?.asks(undefined)).toBe(false);
    expect(cycle.everyTime?.asks({ acceptUnknownBuildValues: true })).toBe(
      true,
    );
  });

  it('stay closed to a key limited to temporary instances', () => {
    expect(INSTANCE_KEY_ROUTES).not.toHaveProperty([cycle.action]);
  });

  it.each([
    [{}, 0],
    [{ revisionNumber: 7, digest: `sha256:${'a'.repeat(64)}` }, 0],
    [{ revisionNumber: 0 }, 1],
    [{ digest: 'latest' }, 1],
    [{ acceptUnknownBuildValues: 'yes' }, 1],
  ])('take %j', (body, problems) => {
    expect(
      validateSync(plainToInstance(PromoteApplicationDto, body)),
    ).toHaveLength(problems);
  });
});
