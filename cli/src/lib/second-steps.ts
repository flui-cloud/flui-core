/** What a person set up to sign in with besides the password. */
export interface SecondSteps {
  person?: string;
  /** Names as the person sees them; empty when only the password is asked. */
  steps?: string[];
  removed?: boolean;
  problem?: string;
}

export const SECOND_STEPS_COMMAND =
  'kubectl -n flui-system exec -i deploy/flui-api -- node -';

/**
 * Runs inside the installation, where the identity provider's credential
 * already is: it is read there and never leaves. Nothing but Node itself is
 * needed, so it works whatever version of Flui the server has.
 */
async function onTheServer(who: string, remove: boolean): Promise<void> {
  const env = process.env;
  const issuer = new URL(env.OIDC_ISSUER || env.ZITADEL_ISSUER || '');
  const base = new URL(
    env.OIDC_PROVIDER_ADMIN_URL ||
      env.OIDC_PROVIDER_INTERNAL_URL ||
      'http://zitadel.flui-system.svc.cluster.local:8080',
  );
  const client: typeof import('node:http') = require(
    base.protocol === 'https:' ? 'node:https' : 'node:http',
  );
  const call = (method: string, path: string, body?: unknown): Promise<any> =>
    new Promise((resolve, reject) => {
      const sent = client.request(
        new URL(path, base),
        {
          method,
          timeout: 15_000,
          headers: {
            Host: issuer.host,
            Authorization: `Bearer ${env.ZITADEL_SERVICE_ACCOUNT_PAT}`,
            'Content-Type': 'application/json',
          },
        },
        (answer) => {
          let text = '';
          answer.on('data', (part) => (text += part));
          answer.on('end', () => {
            if ((answer.statusCode ?? 500) < 300) resolve(JSON.parse(text));
            else reject(new Error(`The sign-in answered ${answer.statusCode}`));
          });
        },
      );
      sent.on('timeout', () =>
        sent.destroy(new Error('The sign-in did not answer')),
      );
      sent.on('error', reject);
      sent.end(body ? JSON.stringify(body) : undefined);
    });
  const found = async (query: object): Promise<any[]> =>
    (await call('POST', '/v2/users', { queries: [query] })).result ?? [];

  const method = 'TEXT_QUERY_METHOD_EQUALS_IGNORE_CASE';
  // In the order the sign-in page reads what is typed there.
  let people: any[] = [];
  for (const query of [
    { loginNameQuery: { loginName: who, method } },
    { userNameQuery: { userName: who, method } },
    { emailQuery: { emailAddress: who, method } },
  ]) {
    people = (await found(query)).filter((one) => one.human);
    if (people.length) break;
  }
  if (people.length !== 1) {
    throw new Error(
      people.length
        ? `More than one person signs in as ${who}`
        : `Nobody signs in as ${who}`,
    );
  }
  const own = `/v2/users/${people[0].userId}`;
  const named = (name?: string) => (name ? `device "${name}"` : 'device');
  const steps: Array<[string, string]> = [];
  const factors =
    (await call('POST', `${own}/authentication_factors/_search`, {})).result ??
    [];
  for (const factor of factors) {
    if (factor.u2f) {
      steps.push([named(factor.u2f.name), `${own}/u2f/${factor.u2f.id}`]);
    } else if (factor.otp) steps.push(['authenticator app', `${own}/totp`]);
    else if (factor.otpSms) steps.push(['code by text', `${own}/otp_sms`]);
    else if (factor.otpEmail) steps.push(['code by email', `${own}/otp_email`]);
  }
  const passkeys =
    (await call('POST', `${own}/passkeys/_search`, {})).result ?? [];
  for (const key of passkeys) {
    steps.push([named(key.name), `${own}/passkeys/${key.id}`]);
  }
  if (remove) for (const [, path] of steps) await call('DELETE', path);
  process.stdout.write(
    JSON.stringify({
      person: people[0].preferredLoginName ?? who,
      steps: steps.map(([name]) => name),
      removed: remove,
    }),
  );
}

export function secondStepsScript(who: string, remove: boolean): string {
  return `(${onTheServer.toString()})(${JSON.stringify(who)}, ${remove}).catch((error) => {
  process.stdout.write(JSON.stringify({ problem: error.message }));
});
`;
}

export function readSecondSteps(output: string): SecondSteps {
  const line = output
    .split('\n')
    .reverse()
    .find((one) => one.trim().startsWith('{'));
  if (!line) throw new Error('The server gave no answer');
  const said = JSON.parse(line) as SecondSteps;
  if (said.problem) throw new Error(said.problem);
  return said;
}
