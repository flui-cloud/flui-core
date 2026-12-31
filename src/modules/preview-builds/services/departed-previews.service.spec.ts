jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('@octokit/rest', () => ({ Octokit: jest.fn() }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));
jest.mock('jwks-rsa', () => ({ JwksClient: jest.fn() }));
jest.mock('jose', () => ({}));
jest.mock('libsodium-wrappers', () => ({}));

import { ConflictException, Logger } from '@nestjs/common';
import { hasLeft } from '../core/preview-workflow-files.core';
import { PreviewWorkflowEntity } from '../entities/preview-workflow.entity';
import { DepartedPreviewsService } from './departed-previews.service';

const MINUTE = 60_000;
const DAY = 24 * 60;
const START = Date.parse('2026-12-30T10:00:00Z');
const refused = (status: number) => Object.assign(new Error('no'), { status });
const silent = () => new Error('silent');

function world(
  answers: Record<string, unknown[]> = {},
  over: Partial<PreviewWorkflowEntity> = {},
) {
  const row = {
    applicationId: 'app',
    repositoryFullName: 'acme/shop',
    stackId: 's1',
    leaving: null,
    application: { id: 'app', deletedAt: null, stackId: null },
    ...over,
  } as unknown as PreviewWorkflowEntity;
  const rows = { current: [row] };
  const asked: string[] = [];
  const query = {
    innerJoin: () => query,
    addSelect: () => query,
    where: () => query,
    orWhere: () => query,
    getMany: async () =>
      rows.current.filter((r) => r.leaving || hasLeft(r.application, r)),
  };
  const answer = (what: string) => {
    asked.push(what);
    const given = answers[what]?.shift();
    if (given instanceof Error) throw given;
    return given;
  };
  const service = new DepartedPreviewsService(
    {
      createQueryBuilder: () => query,
      update: async (_: unknown, set: object) => {
        for (const r of rows.current) Object.assign(r, set);
      },
    } as never,
    {
      takeAwayLeft: async (_: string, delivery: string) => {
        const given = answer(delivery);
        if (delivery === 'pull-request') {
          return { removed: false, pullRequestUrl: given ?? 'https://pr/1' };
        }
        if (given === 'stays') return { removed: false, left: null };
        rows.current = [];
        return { removed: true, left: null };
      },
      withdrawRemoval: async () => answer('withdraw'),
      letGo: async () => {
        answer('let go');
        rows.current = [];
        return {
          repository: 'acme/shop',
          branch: 'main',
          path: 'preview.yml',
          forksPath: 'preview.forks.yml',
          secrets: ['KEY'],
          packages: [],
        };
      },
    } as never,
  );
  const at = (minutes: number) => service.settle(START + minutes * MINUTE);
  const back = () => {
    row.application.stackId = 's1';
  };
  return { rows, row, asked, at, back };
}

describe('the preview files of an application that left', () => {
  const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
  beforeEach(() => warn.mockClear());
  afterAll(() => warn.mockRestore());

  it('stay for a while, then go', async () => {
    const { asked, at, rows } = world();
    await at(0);
    await at(9);
    expect(asked).toEqual([]);
    await at(10);
    expect(asked).toEqual(['push']);
    expect(rows.current).toEqual([]);
  });

  it('go when it is in another stack, whose previews they cannot serve', async () => {
    const { asked, at, row } = world();
    row.application.stackId = 's2';
    await at(0);
    await at(10);
    expect(asked).toEqual(['push']);
  });

  it('stay when it is back in time', async () => {
    const { asked, at, back, row } = world();
    await at(0);
    back();
    await at(2);
    expect(row.leaving).toBeNull();
    await at(60);
    expect(asked).toEqual([]);
  });

  it('are asked for less and less often while GitHub does not answer', async () => {
    const { asked, at } = world({ push: [silent(), silent()] });
    await at(0);
    await at(10);
    await at(12);
    expect(asked).toEqual(['push']);
    await at(20);
    await at(30);
    expect(asked).toEqual(['push', 'push']);
    await at(40);
    expect(asked).toEqual(['push', 'push', 'push']);
  });

  it('are asked for again when the repository was out of reach', async () => {
    const { asked, at, rows } = world({ push: ['stays'] });
    await at(0);
    await at(10);
    expect(rows.current).toHaveLength(1);
    await at(30);
    expect(asked).toEqual(['push', 'push']);
    expect(rows.current).toEqual([]);
  });

  it.each([403, 409, 422])(
    'are proposed once where pushes are refused with %s twice, and forgotten once merged',
    async (status) => {
      const { asked, at, rows } = world({
        push: [refused(status), refused(status)],
        merged: ['stays', 'stays'],
      });
      for (const minute of [0, 10, 30, 120, 600, 1200]) await at(minute);
      expect(asked).toEqual([
        'push',
        'push',
        'pull-request',
        'merged',
        'merged',
        'merged',
      ]);
      expect(rows.current).toEqual([]);
    },
  );

  it('are pushed after a refusal that was only for a moment', async () => {
    const { asked, at, rows } = world({ push: [refused(422)] });
    for (const minute of [0, 10, 30]) await at(minute);
    expect(asked).toEqual(['push', 'push']);
    expect(rows.current).toEqual([]);
  });

  it('are not proposed because Flui itself was busy in the repository', async () => {
    const busy = () => new ConflictException('busy');
    const { asked, at } = world({ push: [busy(), busy(), busy()] });
    for (const minute of [0, 10, 30, 120]) await at(minute);
    expect(asked).toEqual(['push', 'push', 'push']);
  });

  it('are only ever proposed where the person had chosen pull requests', async () => {
    const { asked, at } = world(
      { merged: ['stays'] },
      { delivery: 'pull-request' },
    );
    for (const minute of [0, 10, 60]) await at(minute);
    expect(asked).toEqual(['pull-request', 'merged']);
  });

  it('are proposed again when the pull request could not be opened', async () => {
    const { asked, at } = world(
      { 'pull-request': [silent()], merged: ['stays'] },
      { delivery: 'pull-request' },
    );
    for (const minute of [0, 10, 60, 600]) await at(minute);
    expect(asked).toEqual(['pull-request', 'pull-request', 'merged']);
  });

  it('are no longer proposed once it is back, and it is asked again until that is done', async () => {
    const { asked, at, back, row } = world(
      { withdraw: [silent()] },
      { delivery: 'pull-request' },
    );
    await at(0);
    await at(10);
    back();
    await at(12);
    expect(row.leaving).toMatchObject({ back: true });
    await at(14);
    expect(asked).toEqual(['pull-request', 'withdraw']);
    await at(30);
    expect(asked).toEqual(['pull-request', 'withdraw', 'withdraw']);
    expect(row.leaving).toBeNull();
  });

  it('are looked for on GitHub when it is back after a try nobody could write down', async () => {
    const { asked, at, back, row } = world({ push: [silent()] });
    await at(0);
    await at(10);
    back();
    await at(12);
    expect(asked).toEqual(['push', 'withdraw']);
    expect(row.leaving).toBeNull();
  });

  it('may be merged for two weeks from when that was proposed, the last hour too', async () => {
    const late = 10 * DAY;
    const { asked, at, rows } = world(
      { merged: ['stays'] },
      { delivery: 'pull-request' },
    );
    await at(0);
    await at(late);
    await at(late + 13 * DAY);
    expect(asked).toEqual(['pull-request', 'merged']);
    await at(late + 15 * DAY);
    expect(asked.slice(2)).toEqual(['merged', 'let go']);
    expect(rows.current).toEqual([]);
  });

  it('are left to the person after two weeks, all of them named', async () => {
    const { asked, at } = world({ push: Array.from({ length: 9 }, silent) });
    await at(0);
    await at(13 * DAY);
    expect(asked).toEqual(['push']);
    await at(15 * DAY);
    expect(asked).toEqual(['push', 'let go']);
    expect(warn).toHaveBeenLastCalledWith(
      'Preview files may stay in acme/shop: preview.yml, preview.forks.yml, KEY',
    );
  });
});
