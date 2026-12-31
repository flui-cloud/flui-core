import { NotFoundException } from '@nestjs/common';
import { EmailChoicesService } from './email-choices.service';
import { emailAddressPath, emailsPath, topicOf } from './email-topics';

const build = (
  hears: boolean,
  rows: { userId: string; topic: string; daily?: boolean }[] = [],
  told: string[] = [],
) => {
  const table = (kept: typeof rows) => ({
    find: jest.fn(async ({ where }: { where: object }) =>
      kept.filter((row) =>
        Object.entries(where).every(
          ([key, value]) => row[key as 'topic'] === value,
        ),
      ),
    ),
    delete: jest.fn(),
    upsert: jest.fn(),
  });
  const mutes = table(rows.filter((row) => !row.daily));
  const daily = table(rows.filter((row) => row.daily));
  const waiting = { delete: jest.fn() };
  const settings = {
    find: jest.fn(async () => told.map((userId) => ({ userId }))),
    findOne: jest.fn(async () => null),
    upsert: jest.fn(),
  };
  const service = new EmailChoicesService(
    { get: () => 'flui@example.test' } as never,
    mutes as never,
    { mayHear: async () => hears } as never,
    { existsBy: async () => false } as never,
    waiting as never,
    settings as never,
    daily as never,
  );
  return { service, mutes, daily, waiting, settings };
};
const admin = { userId: 'u1', isAdmin: true } as never;
const owner = { userId: 'u2', isAdmin: false } as never;

describe('what a person is emailed about', () => {
  it('lists everything to an administrator, with what is off', async () => {
    const { service } = build(true, [
      { userId: 'u1', topic: 'sign-in-attempts' },
      { userId: 'u2', topic: 'servers' },
    ]);
    const { topics } = await service.of(admin);
    expect(topics).toHaveLength(9);
    expect(topics.filter((t) => !t.on).map((t) => t.topic)).toEqual([
      'sign-in-attempts',
    ]);
  });

  it('shows only their own things to who runs nothing', async () => {
    const { service, mutes } = build(false);
    const { topics } = await service.of(owner);
    expect(topics.map((t) => t.topic)).toEqual(['applications']);
    await expect(service.choose(owner, 'servers', 'never')).rejects.toThrow(
      NotFoundException,
    );
    expect(mutes.upsert).not.toHaveBeenCalled();
  });

  it('turns one off and on for the caller only', async () => {
    const { service, mutes } = build(true);
    await service.choose(admin, 'servers', 'never');
    expect(mutes.upsert).toHaveBeenCalledWith(
      { userId: 'u1', topic: 'servers' },
      ['userId', 'topic'],
    );
    await service.choose(admin, 'servers', 'now');
    expect(mutes.delete).toHaveBeenCalledWith({
      userId: 'u1',
      topic: 'servers',
    });
  });

  it('silences nobody when the choices cannot be read', async () => {
    const { service, mutes } = build(true);
    mutes.find.mockRejectedValue(new Error('down'));
    expect((await service.heldBack('servers', 'fired', ['u1'])).size).toBe(0);
  });

  it('has one email a day, but not for the report of the week', async () => {
    const { service, mutes, daily, waiting } = build(true, [
      { userId: 'u1', topic: 'servers', daily: true },
    ]);
    const { topics } = await service.of(admin);
    expect(topics.find((t) => t.topic === 'servers')).toMatchObject({
      on: true,
      how: 'daily',
    });
    await service.choose(admin, 'backups', 'daily');
    const backups = { userId: 'u1', topic: 'backups' };
    expect(daily.upsert).toHaveBeenCalledWith(backups, ['userId', 'topic']);
    // A version without the daily email reads only what is turned off.
    expect(mutes.upsert).not.toHaveBeenCalled();
    expect(mutes.delete).toHaveBeenCalledWith(backups);
    expect(waiting.delete).not.toHaveBeenCalled();
    await service.choose(admin, 'servers', 'never');
    const servers = { userId: 'u1', topic: 'servers' };
    expect(waiting.delete).toHaveBeenCalledWith(servers);
    expect(daily.delete).toHaveBeenCalledWith(servers);
    await expect(
      service.choose(admin, 'weekly-report', 'daily'),
    ).rejects.toThrow('once a week');
  });

  it('writes that it is over only to who asked for that by email', async () => {
    const { service } = build(
      true,
      [
        { userId: 'u1', topic: 'servers', daily: true },
        { userId: 'u4', topic: 'servers' },
      ],
      ['u3', 'u4'],
    );
    const people = ['u1', 'u2', 'u3', 'u4'];
    const fired = await service.heldBack('servers', 'fired', people);
    expect([...fired]).toEqual([
      ['u1', 'daily'],
      ['u4', 'never'],
    ]);
    const over = await service.heldBack('servers', 'resolved', people);
    expect(people.filter((id) => !over.has(id))).toEqual(['u3']);
  });

  it('says that it is over in the Inbox only, until the person chooses', async () => {
    const { service, settings } = build(true);
    expect(await service.solvedFor('u1')).toBe('inbox');
    settings.findOne.mockResolvedValue({ solved: 'email' } as never);
    expect(await service.solvedFor('u1')).toBe('email');
  });
});

describe('topicOf', () => {
  it.each([
    ['FluiNodeLoginAttempts', 'node', null, 'sign-in-attempts'],
    ['FluiNodeLoginWithoutCertificate', 'node', null, 'sign-ins'],
    ['FluiNodeDown', 'node', null, 'servers'],
    ['FluiAppDown', 'application', 'app', 'applications'],
    ['FluiAppDown', 'application', null, 'installation'],
    ['FluiBackupFailed', 'backup', 'app', 'backups'],
    ['FluiVolumeNearFull', 'volume', 'app', 'applications'],
    ['FluiVolumeNearFull', 'volume', null, 'servers'],
    ['FluiCertificateExpiring', 'certificate', null, 'certificates'],
    ['FluiSecurityUpdate', 'security', null, 'security-fixes'],
    ['FluiSandboxFull', 'sandbox', null, 'installation'],
  ])('%s of %s', (alertname, fluiKind, applicationId, topic) => {
    expect(topicOf({ alertname, fluiKind, applicationId } as never)).toBe(
      topic,
    );
  });

  it('opens the page on what the email was about', () => {
    expect(emailsPath('servers')).toBe('/account/notifications?about=servers');
    expect(emailAddressPath('d1')).toBe('/account/notifications?address=d1');
  });
});
