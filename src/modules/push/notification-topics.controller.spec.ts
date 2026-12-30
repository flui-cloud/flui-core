import { ForbiddenException } from '@nestjs/common';
import { WEB_SESSION } from '../auth/web-session/web-session.middleware';
import { NotificationTopicsController } from './notification-topics.controller';
import { notificationTopicOf } from './notification-topics.core';

jest.mock('@kubernetes/client-node', () => ({}));

type Req = Parameters<NotificationTopicsController['told']>[0];
const person = {
  user: { userId: 'u1' },
  headers: {},
  [WEB_SESSION]: { state: 'live', sessionId: 's1' },
} as never as Req;
const agent = {
  user: { userId: 'u1', scopes: ['mcp:obs:read'] },
  headers: {},
} as never as Req;

describe('NotificationTopicsController', () => {
  const topics = { of: jest.fn(), choose: jest.fn() };
  const emails = { chooseSolved: jest.fn() };
  const controller = new NotificationTopicsController(
    topics as never,
    emails as never,
  );
  beforeEach(() => jest.clearAllMocks());

  it('changes only what the caller hears', async () => {
    await controller.choose(person, 'servers', { on: false });
    expect(topics.choose).toHaveBeenCalledWith(person.user, 'servers', false);
    await controller.chooseSolved(person, { solved: 'inbox' });
    expect(emails.chooseSolved).toHaveBeenCalledWith('u1', 'inbox');
  });

  it.each([
    ['read them', () => controller.told(agent)],
    ['turn one off', () => controller.choose(agent, 'servers', { on: false })],
    [
      'silence what is over',
      () => controller.chooseSolved(agent, { solved: 'inbox' }),
    ],
  ])('does not let an agent %s', async (_what, call) => {
    await expect(call()).rejects.toBeInstanceOf(ForbiddenException);
    expect(topics.choose).not.toHaveBeenCalled();
    expect(emails.chooseSolved).not.toHaveBeenCalled();
  });
});

describe('notificationTopicOf', () => {
  it.each([
    ['answer', { about: 'servers', applicationId: null }, 'questions'],
    ['problem', { about: 'backups', applicationId: 'a' }, 'backups'],
    ['problem', { about: null, applicationId: 'a' }, 'applications'],
    ['problem', { about: null, applicationId: null }, 'installation'],
    ['minor', { about: null, applicationId: 'a' }, 'finished-work'],
    ['minor', { about: 'weekly-report', applicationId: null }, 'weekly-report'],
  ] as const)('%s of %j is about %s', (ring, item, topic) => {
    expect(notificationTopicOf(item, ring)).toBe(topic);
  });
});
