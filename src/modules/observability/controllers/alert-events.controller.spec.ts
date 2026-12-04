jest.mock('@kubernetes/client-node', () => ({}));
import { ForbiddenException } from '@nestjs/common';
import { AlertEventsController } from './alert-events.controller';

describe('AlertEventsController — infrastructure alerts', () => {
  const build = (mayHear: boolean) => {
    const alertEvents = { listInfrastructure: jest.fn().mockResolvedValue([]) };
    const audience = { mayHear: jest.fn().mockResolvedValue(mayHear) };
    const controller = new AlertEventsController(
      alertEvents as never,
      {} as never,
      {} as never,
      audience as never,
    );
    return { controller, alertEvents, audience };
  };
  const req = (userId: string) => ({ user: { userId, isAdmin: false } });

  it('answers whoever the same alerts ring for, administrator or not', async () => {
    const { controller, alertEvents, audience } = build(true);

    await expect(
      controller.getInfrastructureAlerts({}, req('maintainer-1') as never),
    ).resolves.toEqual(expect.objectContaining({ alerts: [] }));
    expect(audience.mayHear).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'maintainer-1' }),
      '',
    );
    expect(alertEvents.listInfrastructure).toHaveBeenCalled();
  });

  it('refuses a guest before reading anything', async () => {
    const { controller, alertEvents } = build(false);

    await expect(
      controller.getInfrastructureAlerts({}, req('guest-1') as never),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(alertEvents.listInfrastructure).not.toHaveBeenCalled();
  });
});
