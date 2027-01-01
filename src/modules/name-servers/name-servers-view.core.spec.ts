import { ServerNames, sinceTheChange } from './name-servers-view.core';

const server = (follows: boolean | null): ServerNames => ({
  server: 'master',
  reported: true,
  follows,
  source: 'provider',
  nameServers: [{ address: '9.9.9.10', name: 'Quad9', answers: true }],
  alsoOverIpv6: [],
});
const ended = { endedAt: '2027-01-01T13:26:00Z' };
const at = (time: string) => new Date(`2027-01-01T${time}Z`);

describe('what a server said before the last change', () => {
  it('is not taken for a fault until it had the time to say it again', () => {
    expect(sinceTheChange(server(false), ended, at('13:26:05'))).toMatchObject({
      reported: false,
      follows: null,
      nameServers: [],
    });
    expect(sinceTheChange(server(false), ended, at('13:29:01'))).toEqual(
      server(false),
    );
  });

  it('is kept when it agrees, and when nothing was ever changed', () => {
    for (const change of [ended, null, { endedAt: null }]) {
      expect(sinceTheChange(server(true), change, at('13:26:05'))).toEqual(
        server(true),
      );
    }
    expect(sinceTheChange(server(false), null, at('13:26:05'))).toEqual(
      server(false),
    );
  });
});
