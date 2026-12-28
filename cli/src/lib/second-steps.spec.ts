import { spawn } from 'node:child_process';
import { createServer, IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readSecondSteps, secondStepsScript } from './second-steps';

interface Asked {
  method?: string;
  path?: string;
  host?: string;
  authorization?: string;
}

async function onAServer(
  people: Array<Record<string, unknown>>,
  who: string,
  remove: boolean,
) {
  const asked: Asked[] = [];
  const server = createServer((req: IncomingMessage, res) => {
    const { method, url: path, headers } = req;
    asked.push({
      method,
      path,
      host: headers.host,
      authorization: headers.authorization,
    });
    const answers: Record<string, unknown> = {
      '/v2/users': { result: people },
      '/v2/users/u1/authentication_factors/_search': {
        result: [
          { otp: {}, state: 'AUTH_FACTOR_STATE_READY' },
          { u2f: { id: 'k1', name: 'Pixel' } },
        ],
      },
      '/v2/users/u1/passkeys/_search': { result: [{ id: 'p1', name: 'Mac' }] },
    };
    res.end(JSON.stringify(answers[path ?? ''] ?? {}));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  const child = spawn(process.execPath, ['-'], {
    env: {
      OIDC_ISSUER: 'https://auth.example.test',
      OIDC_PROVIDER_ADMIN_URL: `http://127.0.0.1:${port}`,
      ZITADEL_SERVICE_ACCOUNT_PAT: 'secret-pat',
    },
  });
  let output = '';
  child.stdout.on('data', (part) => (output += part));
  child.stderr.on('data', (part) => (output += part));
  child.stdin.end(secondStepsScript(who, remove));
  await new Promise((done) => child.on('close', done));
  await new Promise((done) => server.close(done));
  return { asked, output };
}

const ANN = { userId: 'u1', preferredLoginName: 'ann', human: {} };
const removals = (asked: Asked[]) =>
  asked.filter((one) => one.method === 'DELETE').map((one) => one.path);

describe('letting a person in with the password alone', () => {
  it('says what they set up, and touches nothing', async () => {
    const { asked, output } = await onAServer([ANN], 'ann@example.test', false);
    expect(readSecondSteps(output)).toEqual({
      person: 'ann',
      steps: ['authenticator app', 'device "Pixel"', 'device "Mac"'],
      removed: false,
    });
    expect(removals(asked)).toEqual([]);
    expect(asked[0]).toMatchObject({
      host: 'auth.example.test',
      authorization: 'Bearer secret-pat',
    });
    expect(output).not.toContain('secret-pat');
  });

  it('removes all of it when told to', async () => {
    const { asked } = await onAServer([ANN], 'ann@example.test', true);
    expect(removals(asked)).toEqual([
      '/v2/users/u1/totp',
      '/v2/users/u1/u2f/k1',
      '/v2/users/u1/passkeys/p1',
    ]);
  });

  it.each([
    [[], 'Nobody signs in as x'],
    [[ANN, { ...ANN, userId: 'u2' }], 'More than one person signs in as x'],
    [[{ userId: 'bot', machine: {} }], 'Nobody signs in as x'],
  ])('removes nothing when it is not clear who', async (people, why) => {
    const { asked, output } = await onAServer(people, 'x', true);
    expect(() => readSecondSteps(output)).toThrow(why);
    expect(removals(asked)).toEqual([]);
  });

  it('takes a name as text, whatever is in it', async () => {
    const { output } = await onAServer([], '`${process.exit(9)}`"\')(', true);
    expect(() => readSecondSteps(output)).toThrow('Nobody signs in as');
  });
});
