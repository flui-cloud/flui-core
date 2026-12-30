import { BUILD_CANCELLED } from '../../app-builds/build-cancelled';
import { COMMAND_STATUS } from '../../action-cycle/commands/command.core';
import { scalingNote } from './bell.note';
import { EndedOperation, operationNote } from './operation.note';
import { requestNote } from './request.note';

const at = (minutes: number) =>
  new Date(Date.parse('2026-12-28T10:00:00Z') + minutes * 60_000);

const failed = (over: Partial<EndedOperation> = {}): EndedOperation => ({
  id: 'op',
  recipientUserId: 'ada',
  own: true,
  operationType: 'build_application',
  status: 'FAILED',
  resourceName: 'shop',
  resourceType: 'application',
  applicationId: 'a1',
  applicationName: 'shop',
  applicationThere: true,
  byKey: false,
  byPerson: true,
  rootId: 'op',
  failedBefore: false,
  clusterId: null,
  errorMessage: 'exit code 1',
  createdAt: at(0),
  endedAt: at(10),
  ...over,
});

const request = (status: string) =>
  requestNote(
    {
      id: 'p1',
      ownerUserId: 'ada',
      sentence: 'restart shop',
      createdAt: at(0),
    } as never,
    { status, message: null } as never,
  );

describe('what is worth ringing for', () => {
  it('is long work that failed, not the build its owner cancelled', () => {
    expect(operationNote(failed()).rings).toBe('problem');
    expect(operationNote(failed({ errorMessage: BUILD_CANCELLED })).rings).toBe(
      'minor',
    );
  });

  it('is a request nobody can tell the end of, not one that failed', () => {
    expect(request(COMMAND_STATUS.UNCERTAIN).rings).toBe('problem');
    expect(request(COMMAND_STATUS.FAILED).rings).toBe('minor');
  });

  it('is scaling that went wrong, not scaling that happened', () => {
    const bell = (tone: 'error' | 'success') =>
      scalingNote({ id: 's', groupId: 'g', tab: 'now', tone } as never, at(0));
    expect(bell('error').rings).toBe('problem');
    expect(bell('success').rings).toBeUndefined();
  });
});
