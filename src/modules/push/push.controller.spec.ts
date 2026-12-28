import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { WEB_SESSION } from '../auth/web-session/web-session.middleware';
import { PushController } from './push.controller';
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
  const controller = new PushController(push as unknown as PushService);

  beforeEach(() => jest.clearAllMocks());

  it('registers the browser that asks, for the person signed in on it', async () => {
    await controller.turnOn(person, target);
    expect(push.turnOn).toHaveBeenCalledWith(
      { userId: 'u1', sessionId: 's1' },
      target,
      true,
    );
    expect(await controller.state(person)).toEqual({
      available: true,
      publicKey: 'key',
      browser: 's1',
      on: true,
      everything: true,
    });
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
  ])('does not let an agent %s', async (_name, call) => {
    await expect(call()).rejects.toBeInstanceOf(ForbiddenException);
    expect(push.turnOff).not.toHaveBeenCalled();
  });
});
