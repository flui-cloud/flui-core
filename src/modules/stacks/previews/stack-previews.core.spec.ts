import {
  PREVIEWS_OFF,
  goesAwayAt,
  isOn,
  isPreviewKey,
  numberIn,
  previewKey,
  turnsPreviewsOn,
} from './stack-previews.core';

describe('what turns previews on', () => {
  it.each([
    [undefined, false],
    [{}, false],
    [{ create: false, hours: 5, clusterId: 'c' }, false],
    [{ setUp: [], takeAway: [] }, false],
    [{ create: true }, true],
    [{ update: true }, true],
    [{ remove: true }, true],
    [{ recreate: true }, true],
    // Refused by its own check afterwards: until then it asks.
    [{ remove: 'yes' }, true],
    [{ setUp: ['api'] }, true],
    [{ takeAway: 'api' }, true],
  ])('%j: %s', (body, asks) => expect(turnsPreviewsOn(body)).toBe(asks));

  it('is off to begin with', () => {
    expect([isOn(null), isOn(PREVIEWS_OFF)]).toEqual([false, false]);
    expect(isOn({ ...PREVIEWS_OFF, remove: true })).toBe(true);
  });
});

describe('the key of the instance of a pull request', () => {
  it('says its repository and its number, and no other key does', () => {
    const key = previewKey('42', 7);
    expect([isPreviewKey(key), numberIn(key, '42')]).toEqual([true, 7]);
    expect(numberIn(key, '4')).toBeNull();
    expect(numberIn('job-1', '42')).toBeNull();
    expect([isPreviewKey('job-1'), isPreviewKey(undefined)]).toEqual([
      false,
      false,
    ]);
  });
});

describe('when the instance of a pull request goes', () => {
  const closedAt = new Date('2026-12-28T10:00:00Z');
  const expiresAt = new Date('2026-12-30T10:00:00Z');
  const goes = (row: object, settings: object | null) =>
    goesAwayAt(
      { open: false, closedAt, ...row },
      { expiresAt },
      settings && { ...PREVIEWS_OFF, ...settings },
    ).toISOString();

  it.each([
    ['open', { open: true }, { remove: true }, '2026-12-30T10:00:00.000Z'],
    ['closed', {}, { remove: true }, '2026-12-28T10:00:00.000Z'],
    [
      'closed, with a wait',
      {},
      { remove: true, removeAfterHours: 24 },
      '2026-12-29T10:00:00.000Z',
    ],
    [
      'closed, with a wait beyond its end',
      {},
      { remove: true, removeAfterHours: 99 },
      '2026-12-30T10:00:00.000Z',
    ],
    ['closed, and not removed', {}, {}, '2026-12-30T10:00:00.000Z'],
    ['closed, with nothing set', {}, null, '2026-12-30T10:00:00.000Z'],
    [
      'closed, nobody knows when',
      { closedAt: null },
      { remove: true },
      '2026-12-30T10:00:00.000Z',
    ],
  ])('%s', (_, row, settings, at) => {
    expect(goes(row, settings)).toBe(at);
  });
});
