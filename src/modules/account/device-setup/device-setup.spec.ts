jest.mock('@kubernetes/client-node', () => ({}));

import { runInNewContext } from 'node:vm';
import {
  DEVICE_NOT_ACCEPTED_CODE,
  DEVICE_PAGE_MISSING_CODE,
  DEVICE_SETUP_EXPIRED_CODE,
  DeviceSetupService,
} from './device-setup.service';
import { deviceSetupPage, devicePagePolicy } from './device-setup.page';

const OPTIONS = { publicKey: { challenge: 'Y2g', user: { id: 'dXM' } } };
const PERSON = { userId: 'u', email: 'ann@example.test' } as never;
const ANSWER = { state: 'device.s', code: 'c', browser: 'b' };

const codeOf = async (run: Promise<unknown>): Promise<unknown> =>
  run.then(
    () => 'no error',
    (error) => error.getResponse().code ?? error.getStatus(),
  );

function build(
  opts: {
    outdated?: boolean;
    signedInAs?: string;
  } = {},
) {
  const client = {
    lacksPage: jest.fn().mockResolvedValue(opts.outdated ?? false),
    startSecurityKey: jest.fn().mockResolvedValue(OPTIONS),
    finishSecurityKey: jest.fn().mockResolvedValue(undefined),
  };
  const account = {
    ownerWithPassword: jest.fn().mockResolvedValue({
      sub: 'person-1',
      conn: {
        pat: 'pat',
        host: 'auth.example.test',
        issuer: 'https://auth.example.test',
      },
    }),
    provider: jest.fn((_what: string, run: () => Promise<unknown>) => run()),
  };
  const kept = new Map<string, unknown>();
  const sessions = {
    begin: jest.fn().mockResolvedValue('https://auth.example.test/authorize'),
    answer: jest.fn().mockResolvedValue({
      tokens: { accessToken: 'own-token' },
      clientId: 'web',
      returnTo: '/account',
      sub: opts.signedInAs ?? 'person-1',
    }),
    hold: jest.fn(async (value: unknown) => {
      kept.set('ticket', value);
      return 'ticket';
    }),
    held: jest.fn(async (ticket: string, take: boolean) => {
      const value = kept.get(ticket) ?? null;
      if (take) kept.delete(ticket);
      return value;
    }),
    discard: jest.fn().mockResolvedValue(undefined),
  };
  const bootstrap = {
    getPublicOidcConfig: jest.fn().mockResolvedValue({
      issuer: 'https://auth.example.test/',
      clientId: 'web',
    }),
  };
  const service = new DeviceSetupService(
    account as never,
    client as never,
    sessions as never,
    bootstrap as never,
  );
  const confirm = () => service.confirm(PERSON, 'https://app.test', ANSWER);
  return { service, client, account, sessions, confirm };
}

describe('adding a device', () => {
  it('asks the person to sign in again, for this and nothing else', async () => {
    const { service, sessions, account } = build();
    await service.start(PERSON, 'https://app.test', 'b', 'pw');
    expect(account.ownerWithPassword).toHaveBeenCalledWith(PERSON, 'pw');
    expect(sessions.begin).toHaveBeenCalledWith({
      issuer: 'https://auth.example.test',
      clientId: 'web',
      redirectUri: 'https://app.test/auth/callback',
      returnTo: '/account',
      browser: 'b',
      purpose: 'device',
      loginHint: 'ann@example.test',
    });
  });

  it('does not send anybody to a page that is not there', async () => {
    const { service, sessions, client } = build({ outdated: true });
    expect(
      await codeOf(service.start(PERSON, 'https://app.test', 'b', 'pw')),
    ).toBe(DEVICE_PAGE_MISSING_CODE);
    expect(client.lacksPage).toHaveBeenCalledWith(
      'https://auth.example.test/api/v1/device-setup',
    );
    expect(sessions.begin).not.toHaveBeenCalled();
  });

  it('goes on at the sign-in address, and the page never gets the token', async () => {
    const { service, client, sessions, confirm } = build();
    await expect(confirm()).resolves.toEqual({
      url: 'https://auth.example.test/api/v1/device-setup#ticket',
    });
    expect(sessions.answer).toHaveBeenCalledWith({
      ...ANSWER,
      purpose: 'device',
    });
    expect(client.startSecurityKey).toHaveBeenCalledWith(
      'own-token',
      'auth.example.test',
    );
    await expect(service.options('ticket')).resolves.toEqual({
      options: OPTIONS,
      back: 'https://app.test/account',
    });
  });

  it('adds nothing when another account signed in, and drops its token', async () => {
    const { client, sessions, confirm } = build({ signedInAs: 'person-2' });
    expect(await codeOf(confirm())).toBe(403);
    expect(client.startSecurityKey).not.toHaveBeenCalled();
    expect(sessions.hold).not.toHaveBeenCalled();
    expect(sessions.discard).toHaveBeenCalledWith('web', 'own-token');
  });

  it('adds one device, then drops the token', async () => {
    const { service, client, sessions, confirm } = build();
    await confirm();
    await service.finish('ticket', { id: 'c' }, '  My phone ');
    expect(client.finishSecurityKey).toHaveBeenCalledWith(
      'own-token',
      'auth.example.test',
      { id: 'c' },
      'My phone',
    );
    expect(sessions.discard).toHaveBeenCalledWith('web', 'own-token');
    expect(await codeOf(service.finish('ticket', {}, ''))).toBe(
      DEVICE_SETUP_EXPIRED_CODE,
    );
    expect(await codeOf(service.options('ticket'))).toBe(
      DEVICE_SETUP_EXPIRED_CODE,
    );
  });

  it('says when the provider did not accept it, and drops the token all the same', async () => {
    const { service, client, sessions, confirm } = build();
    await confirm();
    client.finishSecurityKey.mockRejectedValue({ response: { status: 400 } });
    expect(await codeOf(service.finish('ticket', {}, ''))).toBe(
      DEVICE_NOT_ACCEPTED_CODE,
    );
    expect(sessions.discard).toHaveBeenCalled();
  });
});

describe('the page', () => {
  it('shows the name of the device as text, and runs only its own script', () => {
    const page = deviceSetupPage('n0nce', '"><script>alert(1)</script>');
    expect(page.match(/<script/g)).toHaveLength(1);
    expect(page).toContain('<script nonce="n0nce">');
    expect(devicePagePolicy('n0nce')).toContain("default-src 'none'");
    expect(devicePagePolicy('n0nce')).toContain("frame-ancestors 'none'");
  });

  it('has a script that reads', () => {
    const script = /<script nonce="n">([\s\S]*)<\/script>/.exec(
      deviceSetupPage('n', 'x'),
    )?.[1];
    expect(() =>
      // eslint-disable-next-line sonarjs/code-eval -- parses the page's own script, defined and never called
      runInNewContext(`(function () {${script}\n})`, {}),
    ).not.toThrow();
  });
});
