import { holesOf } from './copy-text.core';
import { pointsOutside, writesOutside } from './copy-outside.core';
import { hasLiteralSecret } from './copy-secrets.core';
import { OpenVariable, copyVariables } from './copy-variables.core';
import type { SourceNames } from './source-names.core';

const names: SourceNames = {
  apps: [
    { id: 'db', label: 'db', name: 'db', slug: 'db-k3x9ab', namespace: 'p-a' },
    {
      id: 'web',
      label: 'web',
      name: 'web',
      slug: 'web-q1w2e3',
      namespace: 'p-a',
    },
  ],
  installs: [],
  hosts: [{ host: 'web.example.com', app: 'web', label: 'web' }],
  shared: [
    {
      id: 'mail',
      label: 'mail',
      name: 'mail',
      slug: 'mail-z9y8x7',
      namespace: 'p-b',
      dependency: 'mail',
    },
  ],
  sharedHosts: [{ host: 'search.example.net', dependency: 'search' }],
};

const read = (
  variable: Partial<OpenVariable> & { value: string | null },
  db: Array<Partial<OpenVariable>> = [
    { name: 'PW', value: 'short1', secret: true, generated: true },
  ],
) => {
  const open = (v: Partial<OpenVariable>) =>
    ({ secret: false, value: '', name: 'X', ...v }) as OpenVariable;
  const { variables } = copyVariables(
    [
      { id: 'db', publicDefinition: false, variables: db.map(open) },
      { id: 'web', publicDefinition: true, variables: [open(variable)] },
    ],
    names,
  );
  return variables.get('web')[0];
};
const secret = (value: string, name = 'X') =>
  read({ name, value, secret: true });
const plain = (value: string, name = 'X') => read({ name, value });

/** What this process computed, which another one keeping the machine busy does not change. */
const busyFor = (work: () => void): number => {
  const before = process.cpuUsage();
  work();
  const { user, system } = process.cpuUsage(before);
  return (user + system) / 1000;
};
/** Milliseconds: a few hundred times what it takes, and a tenth of what one bad expression took. */
const ONE_READING = 3000;

describe('what a variable of the source is in a copy', () => {
  it('rebuilds a connection even when its password is too short to look for', () => {
    const v = secret('postgres://app:short1@db-k3x9ab-svc.p-a.svc:5432/app');
    expect(v.original).toBeUndefined();
    expect(holesOf(v.text)).toEqual([
      { put: 'variable', app: 'db', variable: 'PW' },
      { put: 'slug', app: 'db' },
      { put: 'namespace' },
    ]);
  });

  it.each([
    ['a key of somebody else', 'whatever-it-is'],
    [
      'a login that is not one of the stack',
      'postgres://app:other@db-k3x9ab-svc/app',
    ],
    ['a token in the place of the user', 'https://sometoken@web-q1w2e3-svc/'],
    ['a secret in the path', 'http://web-q1w2e3-svc/hooks/9f8e7d6c5b'],
    ['a secret in the query', 'http://web-q1w2e3-svc?key=9f8e7d6c5b'],
  ])('leaves %s with the source', (_, value) => {
    const v = secret(value);
    expect(v).toEqual({
      name: 'X',
      secret: true,
      original: { applicationId: 'web', variable: 'X', why: 'secret' },
    });
  });

  it('treats a password nobody marked as one', () => {
    for (const v of [
      plain('hunter22', 'SMTP_PASSWORD'),
      plain('a1b2c3d4e5f6', 'MAPS_KEY'),
      plain('postgres://u:hunter22@outside.example.org/x'),
      plain('ghp_0123456789abcdefghij'),
      plain('-----BEGIN PRIVATE KEY-----\nabc'),
    ]) {
      expect(v.original?.why).toBe('secret');
      expect(v.secret).toBe(true);
      expect(JSON.stringify(v)).not.toMatch(/hunter22|a1b2c3|ghp_|BEGIN/);
    }
  });

  it('keeps what is plainly no secret', () => {
    const kept: Array<[string, string]> = [
      ['USE_TOKEN', 'true'],
      ['DB_PASSWORD_FILE', '/run/secrets/db'],
      ['SESSION_SECRET', '/run/secret'],
      ['CACHE_KEY', 'orders'],
      ['URL', 'postgres://${DB_USER}:${DB_PASSWORD}@localhost/x'],
      ['LEVEL', 'info'],
    ];
    for (const [name, value] of kept) {
      expect(plain(value, name)).toEqual({
        name,
        secret: false,
        text: value,
        asIs: true,
      });
    }
  });

  const RANDOM = 'q8Z1xkP0aaZk29dkPq1b';
  it.each([
    ['APP_KEYS', 'q8Z1xkP0aa==,Zk29dkPq1b=='],
    ['API_TOKEN_SALT', RANDOM],
    ['ENCRYPTION_SALT', RANDOM],
    ['PASSWORD_PEPPER', RANDOM],
    ['JWT_SECRETS', 'one-of-them,and-another'],
    ['API_KEYS', 'abcd1234'],
    ['SMTP_PASS', 'hunter22'],
    ['SMTPPASS', 'hunter22'],
    ['PASS', 'hunter22'],
    ['smtpPassword', 'hunter22'],
    ['DB_PASSWORD', '12345'],
    ['PIN', '123456'],
    ['STRIPE_SECRET_KEY_LIVE', 'abcdefgh1'],
    ['OPENAI_KEY_PROD', RANDOM],
    ['JWT_SECRET_2', 'not-a-number'],
    ['GITHUB_TOKEN_FOR_CI', RANDOM],
    ['BASIC_AUTH', 'admin:hunter22'],
    ['WALLET_SEED', 'army van defense carry'],
    ['SENDGRID', RANDOM],
    ['ALGOLIA_ADMIN', '0f1e2d3c4b5a69788796a5b4c3d2e1f0'],
    ['BOT', '110201543:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw'],
    ['STORAGE', 'AccountName=acme;AccountKey=abcd1234==;Suffix=x'],
    ['MSSQL', 'Server=tcp:db,1433;User Id=sa;Pwd=hunter22;'],
    ['HEADER', 'Basic YWRtaW46aHVudGVyMjI='],
  ])('holds back a password by its name or by its shape: %s', (name, value) => {
    const v = plain(value, name);
    expect(v.original?.why).toBe('secret');
    expect(JSON.stringify(v)).not.toContain(value);
  });

  it.each([
    ['S3_BUCKET', 'shop-prod-uploads'],
    ['MAX_TOKENS', '128000'],
    ['TOKEN_TTL', '3600000'],
    ['SECRET_NAME', 'orders-api-secret-1'],
    ['BYPASS', 'internal-only'],
    ['GIT_SHA', '0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c'],
    ['TENANT_ID', '0f1e2d3c-4b5a-4978-8796-a5b4c3d2e1f0'],
    ['QUEUE', 'MyCompanyProductionQueue2'],
    ['AUTH', 'auth:9000'],
    ['LEVEL', 'info'],
  ])('copies %s as it is, and says so', (name, value) => {
    expect(plain(value, name)).toMatchObject({ text: value, asIs: true });
  });

  it('says so too when only a name in it was changed', () => {
    const v = plain('web-q1w2e3 with things of the original', 'NOTE');
    expect(v.asIs).toBe(true);
    for (const value of [
      'http://web-q1w2e3-svc.p-a.svc.cluster.local:80',
      'https://web.example.com',
      'web-q1w2e3',
    ]) {
      expect(plain(value).asIs).toBeUndefined();
    }
  });

  it('leaves a mailbox at a public address as it is', () => {
    expect(plain('noreply@web.example.com', 'MAIL_FROM').text).toBe(
      'noreply@web.example.com',
    );
    expect(holesOf(plain('deploy@web.example.com:/srv').text)).toHaveLength(1);
  });

  it('asks before the copy uses an address outside the stack', () => {
    const asks = (value: string, name = 'X') =>
      plain(value, name).original?.why;
    expect(asks('https://api.partner.example/v1')).toBe('address');
    expect(asks('kafka.partner.example:9092')).toBe('address');
    expect(asks('203.0.113.9')).toBe('address');
    expect(asks('queue.partner.example', 'QUEUE_HOST')).toBe('address');
    expect(asks('https://web.example.com/x')).toBeUndefined();
    expect(asks('http://web-q1w2e3-svc.p-a.svc.cluster.local')).toBeUndefined();
    expect(asks('http://localhost:3000')).toBeUndefined();
    expect(asks('https://search.example.net:9200')).toBeUndefined();
    expect(asks('com.example.Application')).toBeUndefined();
    expect(asks('application.yaml')).toBeUndefined();
    expect(asks('someone@partner.example')).toBeUndefined();
  });

  it('does not take the password of what the stack shares', () => {
    const v = read({
      name: 'X',
      value: '',
      secret: true,
      externalSecretRef: { secretName: 'mail-z9y8x7-secret', key: 'PW' },
    });
    expect(v.original.why).toBe('shared');
  });

  it('gives one secret written in two places one value', () => {
    const v = read({ value: 'a-generated-one-1', secret: true }, [
      { name: 'PW', value: 'a-generated-one-1', secret: true, generated: true },
    ]);
    expect(v.text).toEqual({
      $text: [{ put: 'variable', app: 'db', variable: 'PW' }],
    });
  });

  it('draws a value like the one a flui.yaml asked for', () => {
    const drawn = (value: string) =>
      read({ value, secret: true, generated: true }).draws;
    expect(drawn('0a1b'.repeat(16))).toEqual({
      draw: 'random',
      length: 64,
      format: 'hex',
    });
    expect(drawn('Ab1'.repeat(10))).toEqual({ draw: 'random', length: 30 });
  });

  it('says nothing of a value it could not open', () => {
    expect(read({ value: null, secret: true }).original).toMatchObject({
      why: 'secret',
      shut: 'sealed',
    });
    const elsewhere = { secretName: 'made-by-hand', key: 'K' };
    expect(
      read({ value: '', secret: true, externalSecretRef: elsewhere }).original,
    ).toMatchObject({ why: 'secret', shut: 'elsewhere' });
  });

  it.each([
    'password: hunter22',
    '{"api_key": "abcd1234"}',
    'run --token=abcd1234 --x',
    'run --db-password hunter22',
    'DB_PASSWORD=hunter22 ./start',
    'Authorization: Bearer 0123456789abcdef0',
    'Authorization: Basic YWRtaW46aHVudGVyMjI=',
    'auth: { user: shop, pass: hunter22 }',
    'SMTPPASS=hunter22 ./send',
    'AccountName=acme;AccountKey=abcd1234==',
    'Server=db;Pwd=hunter22;',
    'x eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.dBjftJeZ4CVP y',
  ])('sees the password in %s', (text) => {
    expect(hasLiteralSecret(text)).toBe(true);
  });

  it.each([
    'password: ${DB_PASSWORD}',
    'password = process.env.DB_PASSWORD',
    'password: {{ db_password }}',
    'password_encryption = scram-sha-256',
    'secret: /run/secrets/x',
    'require_token: true',
    'tokens per minute',
    'pass: always',
    'proxy_pass http://upstream',
    'Basic authentication is off',
    'token_ttl: 3600',
    'the password is asked for at the first login',
  ])('sees none in %s', (text) => {
    expect(hasLiteralSecret(text)).toBe(false);
  });

  it.each([
    'a',
    'aB1',
    'a.',
    'password ',
    '1:',
    '-',
    '-eyJ',
    'eyJ.',
    'eyJaaaaaaaaaa.',
    'sk-',
    'SG.a',
    'Bearer ',
    'Bearer a1',
    'Basic aaaaaaaa',
    '-----BEGIN A ',
    'a://',
    'a://b:',
    'a:',
    '@',
    'x@',
    '--a',
    '--token ',
    '#',
    '\n#',
    ' ',
    'x0own0x',
    'web-q1w2e3',
    'web-q1w2e3-svc.',
    'ops@web.example.com',
    '{{',
    '?ssl=a&',
  ])('reads as much of %j as somebody cares to write', (piece) => {
    const text = piece.repeat(400_000 / piece.length);
    for (const written of [text, `a://${text}!`, `a://u:p@${text}`]) {
      const spent = busyFor(() => {
        hasLiteralSecret(written);
        pointsOutside('X', written);
        writesOutside(written);
        read({ value: written });
      });
      expect(spent).toBeLessThan(ONE_READING);
    }
  });

  it.each([
    'curl -X POST https://api.partner.example/v1/send',
    'psql -h db.partner.example -c "select 1"',
    'wait-for kafka.partner.example:9092',
    'node worker.js --redis-host=cache.partner.example',
    'scp out.csv drop@files.partner.example:/in',
    'ssh drop@files.partner.example ls',
    'upstream:\n  host: api.partner.example\n',
    '{"brokers": ["203.0.113.9:9092"]}',
  ])('sees where %j goes', (text) => {
    expect(writesOutside(text)).toBe(true);
  });

  it.each([
    'node server.js --config app.yaml',
    '# see https://docs.partner.example\nport: 80',
    '<svg xmlns="http://www.w3.org/2000/svg">',
    'curl http://localhost:3000/health',
    'mail ops@partner.example',
    'python -m app.main 0.0.0.0:8000',
    'java -jar shop.jar com.example.Shop',
  ])('sees that %j goes nowhere else', (text) => {
    expect(writesOutside(text)).toBe(false);
  });

  it('knows a password in a text from the place of one', () => {
    expect(hasLiteralSecret('redis://:abc@x')).toBe(true);
    expect(hasLiteralSecret('redis://:$PW@x redis://:{{pw}}@x')).toBe(false);
    expect(pointsOutside('X', 'see README.md')).toBe(false);
  });
});
