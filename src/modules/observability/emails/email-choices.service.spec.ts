import { NotFoundException } from '@nestjs/common';
import { EmailChoicesService } from './email-choices.service';
import { emailAddressPath, emailsPath, topicOf } from './email-topics';

const build = (
  hears: boolean,
  rows: { userId: string; topic: string }[] = [],
) => {
  const mutes = {
    find: jest.fn(async ({ where }: { where: object }) =>
      rows.filter((row) =>
        Object.entries(where).every(
          ([key, value]) => row[key as 'topic'] === value,
        ),
      ),
    ),
    delete: jest.fn(),
    upsert: jest.fn(),
  };
  const service = new EmailChoicesService(
    { get: () => 'flui@example.test' } as never,
    mutes as never,
    { mayHear: async () => hears } as never,
    { existsBy: async () => false } as never,
  );
  return { service, mutes };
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
    await expect(service.choose(owner, 'servers', false)).rejects.toThrow(
      NotFoundException,
    );
    expect(mutes.upsert).not.toHaveBeenCalled();
  });

  it('turns one off and on for the caller only', async () => {
    const { service, mutes } = build(true);
    await service.choose(admin, 'servers', false);
    expect(mutes.upsert).toHaveBeenCalledWith(
      { userId: 'u1', topic: 'servers' },
      ['userId', 'topic'],
    );
    await service.choose(admin, 'servers', true);
    expect(mutes.delete).toHaveBeenCalledWith({
      userId: 'u1',
      topic: 'servers',
    });
  });

  it('silences nobody when the choices cannot be read', async () => {
    const { service, mutes } = build(true);
    mutes.find.mockRejectedValue(new Error('down'));
    expect((await service.mutedBy('servers')).size).toBe(0);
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
    expect(emailsPath('servers')).toBe('/account/emails?about=servers');
    expect(emailAddressPath('d1')).toBe('/account/emails?address=d1');
  });
});
