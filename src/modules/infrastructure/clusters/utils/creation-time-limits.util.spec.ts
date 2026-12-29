import {
  createClusterTimeoutMs,
  FIRST_SERVER_LIMIT_MS,
  INSTALL_COMMAND_LIMIT_MS,
  JOIN_LIMIT_MS,
  PLATFORM_INSTALL_LIMIT_MS,
  SERVER_PURCHASE_LIMIT_MS,
} from './creation-time-limits.util';

describe('how long a creation may run before the queue starts another beside it', () => {
  const standing = { workers: 0, laterServers: 0, ownServer: false };
  const always = FIRST_SERVER_LIMIT_MS + PLATFORM_INSTALL_LIMIT_MS;
  const bought = SERVER_PURCHASE_LIMIT_MS + always;
  const worker = SERVER_PURCHASE_LIMIT_MS + JOIN_LIMIT_MS;

  it.each([
    ['one server', standing, bought],
    [
      'a server of the person’s own',
      { ...standing, ownServer: true },
      INSTALL_COMMAND_LIMIT_MS + always,
    ],
    ['two workers', { ...standing, workers: 2 }, bought + worker],
    ['nineteen workers', { ...standing, workers: 19 }, bought + 10 * worker],
    [
      'three locations',
      { ...standing, laterServers: 2 },
      bought + 2 * (15 * 60_000 + JOIN_LIMIT_MS + 15 * 60_000),
    ],
  ])('is more than %s can take', (_what, shape, longest) => {
    expect(createClusterTimeoutMs(shape)).toBeGreaterThan(longest);
  });
});
