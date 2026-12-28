import { runsMeanwhile, whyLost, whyUnknown } from './original-stop-runs.core';

const NOW = Date.parse('2027-01-13T02:00:00Z');
const of = (...crons: Array<string | [string, string]>) =>
  runsMeanwhile(
    crons.map((one, i) => {
      const [cron, timeZone] = Array.isArray(one) ? one : [one, null];
      return { name: `job-${i + 1}`, app: 'api', cron, timeZone };
    }),
    NOW,
  );
const at = (time: string) => new Date(`2027-01-13T${time}:00Z`);

describe('the scheduled jobs of an original that stops for 15 minutes', () => {
  it.each([
    ['0 2 * * *', null],
    ['1 2 * * *', '02:01'],
    ['15 2 * * *', '02:15'],
    ['16 2 * * *', null],
  ])('lose the run of %s when it falls in them: %s', (cron, lost) => {
    expect(of(cron).lost?.at ?? null).toEqual(lost && at(lost));
  });

  it('are read in the time zone they are written in', () => {
    expect(of(['5 3 * * *', 'Europe/Rome']).lost.at).toEqual(at('02:05'));
    expect(of(['5 3 * * *', 'Europe/London']).lost).toBeNull();
  });

  it.each(['@midnight', '@daily'])('are read when it says %s', (cron) => {
    const { lost, unknown } = of([cron, 'Etc/GMT+2']);
    expect(unknown).toEqual([]);
    expect(lost).toBeNull();
    expect(of([cron, 'Etc/GMT-22']).unknown).toHaveLength(1);
    expect(
      runsMeanwhile(
        [{ name: 'j', app: 'api', cron }],
        Date.parse('2027-01-12T23:50:00Z'),
      ).lost.at,
    ).toEqual(at('00:00'));
  });

  it('only lose one that another makes up for within the hour', () => {
    const { lost, often } = of('*/5 * * * *', '10 * * * *');
    expect(lost).toBeNull();
    expect(often).toHaveLength(2);
  });

  it('lose the last of several in a row, which nothing makes up for', () => {
    expect(of('2-12/5 2 * * *').lost.at).toEqual(at('02:12'));
  });

  it('say from when none of them is lost, one after the other', () => {
    const all = of('5 2 * * *', '15 2 * * *', '30 2 * * *', '0 9 * * *');
    expect(all.lost.schedule.name).toBe('job-1');
    expect(all.from).toEqual(at('02:31'));
    expect(whyLost(all)).toMatch(/"job-1" of "api" runs at 02:05 UTC/);
    expect(whyLost(all)).toMatch(/Ask for it from 02:31 UTC/);
  });

  it('are named when nobody can tell when they run', () => {
    const all = of('@every 7h', 'CRON_TZ=Asia/Tokyo 0 3 * * *', '0 9 * * *');
    expect(all.lost).toBeNull();
    expect(all.unknown).toHaveLength(2);
    expect(whyUnknown(all)).toMatch(
      /"job-1" of "api" \("@every 7h"\), "job-2" of "api" \("CRON_TZ=Asia\/Tokyo 0 3 \* \* \*"\) runs/,
    );
  });
});
