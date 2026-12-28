import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { InboxController } from './inbox.controller';
import { INBOX_KIND } from './inbox.core';
import { InboxService } from './inbox.service';

const person = { user: { userId: 'u1' }, headers: {} };
const agent = {
  user: { userId: 'u1', scopes: ['mcp:obs:read'] },
  headers: {},
};

describe('InboxController', () => {
  const items = Object.values(INBOX_KIND).map((kind) => ({ id: kind, kind }));
  const inbox = {
    list: jest.fn().mockResolvedValue({ items, unread: 2, waiting: 1 }),
    markRead: jest.fn().mockResolvedValue(1),
    archive: jest.fn().mockResolvedValue(1),
    unarchive: jest.fn().mockResolvedValue(1),
    one: jest.fn(async (_user: unknown, id: string) =>
      items.find((i) => i.id === id),
    ),
    remove: jest.fn().mockResolvedValue(undefined),
  };
  const controller = new InboxController(inbox as unknown as InboxService);
  const as = (req: unknown) => req as Parameters<InboxController['list']>[0];

  beforeEach(() => jest.clearAllMocks());

  it('shows the person everything, and an agent neither requests nor notices of access', async () => {
    const kinds = async (req: unknown) =>
      (await controller.list(as(req), {})).items.map((i) => i.kind);
    expect(await kinds(person)).toEqual(Object.values(INBOX_KIND));
    const seen = await kinds(agent);
    expect(seen).not.toContain(INBOX_KIND.REQUEST);
    expect(seen).not.toContain(INBOX_KIND.NOTICE);
    expect(seen).toHaveLength(items.length - 2);
  });

  it('opens one item, and for an agent only what its list shows', async () => {
    const one = async (req: unknown, id: string) =>
      (await controller.one(as(req), id)).kind;
    expect(await one(person, INBOX_KIND.REQUEST)).toBe(INBOX_KIND.REQUEST);
    expect(await one(agent, INBOX_KIND.OPERATION)).toBe(INBOX_KIND.OPERATION);
    await expect(one(agent, INBOX_KIND.REQUEST)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(one(person, 'gone')).rejects.toBeInstanceOf(NotFoundException);
  });

  it.each([
    ['read', () => controller.read(as(agent), {})],
    ['archive', () => controller.archive(as(agent), { ids: ['a'] })],
    ['unarchive', () => controller.unarchive(as(agent), { ids: ['a'] })],
    ['remove', async () => controller.remove(as(agent), 'a')],
  ])('does not let an agent %s', async (_name, call) => {
    await expect(call()).rejects.toBeInstanceOf(ForbiddenException);
    for (const change of [
      inbox.markRead,
      inbox.archive,
      inbox.unarchive,
      inbox.remove,
    ])
      expect(change).not.toHaveBeenCalled();
  });

  it('changes only the Inbox of the caller', async () => {
    await controller.archive(as(person), { ids: ['a'] });
    expect(inbox.archive).toHaveBeenCalledWith('u1', ['a']);
  });
});
