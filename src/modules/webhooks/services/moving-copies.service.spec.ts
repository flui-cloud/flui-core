import {
  applicationMoveWindows,
  databaseMoveWindows,
  heldForMove,
} from './moving-copies.service';

const at = (iso: string) => new Date(`2026-12-14T${iso}Z`);

describe('the time a move builds a copy', () => {
  it('runs for a database from the move until the promotion', () => {
    const [w] = databaseMoveWindows([
      {
        dstAppId: 'dst',
        createdAt: at('12:27:48'),
        promoteConfirmedAt: at('12:43:58'),
        finishedAt: at('12:45:00'),
      } as any,
    ]);
    expect(w).toEqual({
      appId: 'dst',
      from: at('12:27:48'),
      until: at('12:43:58'),
    });
  });

  it('is still open for a database not promoted yet', () => {
    const [w] = databaseMoveWindows([
      { dstAppId: 'dst', createdAt: at('12:27:48') } as any,
    ]);
    expect(w.until).toBeNull();
  });

  it('ignores a database move that has no destination yet', () => {
    expect(databaseMoveWindows([{ createdAt: at('12:00:00') } as any])).toEqual(
      [],
    );
  });

  it('ends for an application when the bridge started carrying it', () => {
    const [w] = applicationMoveWindows([
      {
        srcAppId: 'app',
        targetClusterId: 'sbx',
        createdAt: at('12:39:13'),
        bridgeState: { activatedAt: '2026-12-14T12:43:32.617Z' },
        dnsFlippedAt: at('12:45:02'),
      } as any,
    ]);
    expect(w).toEqual({
      appId: 'app',
      clusterId: 'sbx',
      from: at('12:39:13'),
      until: new Date('2026-12-14T12:43:32.617Z'),
    });
  });

  it('ends at the DNS flip, then at the end of the move, without a bridge', () => {
    const [flipped, finished] = applicationMoveWindows([
      {
        srcAppId: 'a',
        targetClusterId: 'c',
        createdAt: at('12:00:00'),
        dnsFlippedAt: at('12:10:00'),
      } as any,
      {
        srcAppId: 'b',
        targetClusterId: 'c',
        createdAt: at('12:00:00'),
        finishedAt: at('12:20:00'),
      } as any,
    ]);
    expect(flipped.until).toEqual(at('12:10:00'));
    expect(finished.until).toEqual(at('12:20:00'));
  });
});

describe('an alert held for a move', () => {
  const db = { appId: 'dst', from: at('12:27:48'), until: at('12:43:58') };
  const app = {
    appId: 'app',
    clusterId: 'sbx',
    from: at('12:39:13'),
    until: null,
  };

  it('is one that started while the copy was being built', () => {
    expect(
      heldForMove({ applicationId: 'dst', startsAt: at('12:34:00') }, [db]),
    ).toBe(true);
  });

  it('is not one that started before the move or after the copy took over', () => {
    expect(
      heldForMove({ applicationId: 'dst', startsAt: at('12:00:00') }, [db]),
    ).toBe(false);
    expect(
      heldForMove({ applicationId: 'dst', startsAt: at('12:43:58') }, [db]),
    ).toBe(false);
  });

  it("is, for an application, only the copy on the move's destination", () => {
    expect(
      heldForMove(
        { applicationId: 'app', clusterId: 'sbx', startsAt: at('12:40:00') },
        [app],
      ),
    ).toBe(true);
    expect(
      heldForMove(
        { applicationId: 'app', clusterId: 'source', startsAt: at('12:40:00') },
        [app],
      ),
    ).toBe(false);
  });

  it('is never an alert no application owns', () => {
    expect(heldForMove({ startsAt: at('12:34:00') }, [db, app])).toBe(false);
  });
});
