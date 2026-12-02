jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('jose', () => ({}));

import { DATA_DOOR_KEY } from '../../iam/decorators/data-door.decorator';
import { ApplicationLogsController } from './application-logs.controller';

const isDataDoor = (method: keyof ApplicationLogsController) =>
  Reflect.getMetadata(
    DATA_DOOR_KEY,
    ApplicationLogsController.prototype[method],
  ) === true;

describe('what an application log route reaches', () => {
  it('counts lines per level without reaching their content', () => {
    expect(isDataDoor('getAppLogVolume')).toBe(false);
    expect(isDataDoor('getApplicationLogVolume')).toBe(false);
  });

  it('reads the lines themselves only with data access', () => {
    expect(isDataDoor('getAppLogs')).toBe(true);
    expect(isDataDoor('getApplicationLogs')).toBe(true);
    expect(isDataDoor('logSources')).toBe(true);
    expect(isDataDoor('lokiDebug')).toBe(true);
  });
});
