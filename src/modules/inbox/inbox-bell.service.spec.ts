import { InboxBellService } from './inbox-bell.service';
import type { BellNews } from './sources/bell.note';

const news = (kind: BellNews['kind']): BellNews => ({
  id: 'e1',
  kind,
  title: 'web is down',
  severity: 'critical',
  summary: null,
  startsAt: new Date('2026-12-30T10:00:00Z'),
  needs: ['cluster:manage'],
});

function build() {
  const put = jest.fn().mockResolvedValue(null);
  const holders = jest.fn().mockResolvedValue([
    { recipientUserId: 'ada', needs: ['cluster:manage'] },
    { recipientUserId: 'left', needs: null },
  ]);
  const bell = new InboxBellService();
  bell.connect(put, holders);
  return { bell, put, holders };
}

it('lets a follower read it without what the others need', async () => {
  const { bell, put, holders } = build();
  await bell.ring(['ada'], news('fired'), ['ada', 'mate']);
  expect(
    put.mock.calls.map(([note]) => [note.recipientUserId, note.needs]),
  ).toEqual([
    ['ada', ['cluster:manage']],
    ['mate', null],
  ]);
  expect(holders).not.toHaveBeenCalled();
});

it('closes it without a sound for who was told it began and hears no more of it', async () => {
  const { bell, put, holders } = build();
  await bell.ring(['ada'], news('resolved'));
  expect(holders).toHaveBeenCalledWith('alert:e1');
  expect(put).toHaveBeenCalledTimes(2);
  expect(put.mock.calls[1][0]).toMatchObject({
    recipientUserId: 'left',
    needs: null,
    state: 'done',
    quiet: true,
    onlyIfThere: true,
  });
});
