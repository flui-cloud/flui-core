import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { WEB_SESSION } from '../auth/web-session/web-session.middleware';
import { PushController } from './push.controller';
import { NotificationChoicesService } from './notification-choices.service';
import { PushService } from './push.service';

jest.mock('@kubernetes/client-node', () => ({}));

type Req = Parameters<PushController['state']>[0];
const live = { [WEB_SESSION]: { state: 'live', sessionId: 's1' } };
const person = { user: { userId: 'u1' }, headers: {}, ...live } as never as Req;
const apiKey = { user: { userId: 'u1' }, headers: {} } as never as Req;
const agent = {
  user: { userId: 'u1', scopes: ['mcp:obs:read'] },
  headers: {},
} as never as Req;
const target = {
  endpoint: 'https://web.push.apple.com/a',
  p256dh: 'p',
  auth: 'a',
  everything: true,
};

describe('PushController', () => {
  const push = {
    publicKey: 'key',
    of: jest.fn().mockResolvedValue({ everything: true }),
    turnOn: jest.fn().mockResolvedValue(undefined),
    turnOff: jest.fn().mockResolvedValue(true),
    test: jest.fn().mockResolvedValue(['sent']),
  };
  const choices = {
    list: jest.fn().mockResolvedValue([]),
    choose: jest.fn().mockResolvedValue(undefined),
    forget: jest.fn().mockResolvedValue(undefined),
  };
  const controller = new PushController(
    push as unknown as PushService,
    choices as unknown as NotificationChoicesService,
  );

  beforeEach(() => jest.clearAllMocks());

  it('registers the browser that asks, for the person signed in on it', async () => {
    await controller.turnOn(person, target);
    expect(push.turnOn).toHaveBeenCalledWith(
      { userId: 'u1', sessionId: 's1' },
      target,
      target,
    );
    expect(await controller.state(person)).toEqual({
      available: true,
      publicKey: 'key',
      browser: 's1',
      on: true,
      everything: true,
      names: true,
    });
  });

  it('takes the choice of a person from a key too, always as their own', async () => {
    await controller.choose(apiKey, 'project', 'p1', { level: 'nothing' });
    expect(choices.choose).toHaveBeenCalledWith(
      apiKey.user,
      'project',
      'p1',
      'nothing',
    );
    await controller.forget(apiKey, 'project', 'p1');
    expect(choices.forget).toHaveBeenCalledWith('u1', 'project', 'p1');
  });

  it('has nothing to register without a signed-in browser', async () => {
    expect(await controller.state(apiKey)).toMatchObject({
      available: false,
      on: false,
    });
    await expect(controller.turnOn(apiKey, target)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(controller.test(apiKey)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(push.turnOn).not.toHaveBeenCalled();
  });

  it('lets a key turn another browser off, and says when there was none', async () => {
    await controller.turnOffOther(apiKey, 's2');
    expect(push.turnOff).toHaveBeenCalledWith('u1', 's2');
    push.turnOff.mockResolvedValueOnce(false);
    await expect(controller.turnOffOther(apiKey, 's2')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it.each([
    ['read', () => controller.state(agent)],
    ['turn on', () => controller.turnOn(agent, target)],
    ['turn off', () => controller.turnOff(agent)],
    ['turn off elsewhere', () => controller.turnOffOther(agent, 's1')],
    ['test', () => controller.test(agent)],
    ['read the choices', async () => controller.chosen(agent)],
    ['read one', () => controller.chosenAbout(agent, 'project', 'p1')],
    [
      'choose',
      () => controller.choose(agent, 'application', 'a1', { level: 'nothing' }),
    ],
    ['forget a choice', () => controller.forget(agent, 'application', 'a1')],
  ])('does not let an agent %s', async (_name, call) => {
    await expect(call()).rejects.toBeInstanceOf(ForbiddenException);
    expect(push.turnOff).not.toHaveBeenCalled();
    expect(choices.choose).not.toHaveBeenCalled();
  });
});
