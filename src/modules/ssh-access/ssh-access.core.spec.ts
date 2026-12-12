import {
  PublicKeyRejected,
  authorizedKeyOf,
  isSafeUser,
  keyLineOf,
  parsePublicKey,
  parseSshRead,
  sshProblemOf,
} from './ssh-access.core';
import { SSH_MARK } from './ssh-access.scripts';

const ED25519 =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIC9aIpxssrUm25bmCv1xBXTX9smZLjqcOVpB0tm9bOqY person@laptop';
const RSA_2048 =
  'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQCgiX14DPNNJ7J+1UGDT0+CYmUiAGG4iymMWFW4m2ipO9u4ckCI68oJZ6aMb8xrGjkpkvpWmvqFftS4+Kbbhqi7vyO8XRCX7Cp8VX0ID6Ay4si7PUjXwkNQXtiuqJ36h/egwOqQWvVBdq1sj0ECaFHQA+bkiZaN8qSbzrx+QiYWKTOqzC17/hYIJz4aqz3QpVHoiOrWW/TK5AtBp0L+k1wx6wNWIgLtZqXyFthTDUCIIc5ZKq4JtcAUrv/9lkyHrYUqDENhB+9ToL4UI1XCXW9bgt1NS1oZLIOhZRJGeqSw+pSb1epHmOjELTXhDkD53YFQ0bbqR5UBUmQcsKJjzi13 rsa';
const RSA_1024 =
  'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAAAgQDLvAzvuJ2dslqS6iSAmanEoSAQS1S29xfcHY54fC9d91OiOC+zg9Ptz+cN2cqel4/NYOG5dlRDlc0QYNQAq/zEbfihP8MTlpJLTlOHo0FGZkHe7jmCyqw46XlACK3RTg53Tqt2rmwuaW+sV1+SMaVf2stguLjQQlpjx5IGIfgTSw== old';
const ECDSA =
  'ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBG1j+cwqvEws7GQaDUlSrdLEfnYuzB+wokuaqlQe17Rj4NfNkE3KZEBe/itUYX8Xo8bo1sx3pTuhGWU8gaKlj4Q= ec';

const rejection = (input: string) => {
  try {
    parsePublicKey(input);
  } catch (error) {
    expect(error).toBeInstanceOf(PublicKeyRejected);
    return (error as Error).message;
  }
  throw new Error('accepted');
};

describe('a public key a person pastes', () => {
  it('is read down to its fingerprint, as ssh-keygen -l prints it', () => {
    expect(parsePublicKey(`  ${ED25519}\n`)).toEqual({
      type: 'ssh-ed25519',
      blob: ED25519.split(' ')[1],
      comment: 'person@laptop',
      fingerprint: 'SHA256:H073C8ENGqC+UpXLud4YMkYDn0zVvLE0uRn9uDtzzJA',
    });
    expect(parsePublicKey(RSA_2048).fingerprint).toBe(
      'SHA256:t00X4XIan2YFmXqZgy447wvOVHtLQ448WbZSyPWjZmM',
    );
    expect(parsePublicKey(ECDSA).fingerprint).toBe(
      'SHA256:GyY4DWtdnvTenGoQz8ZkiPGe5Zf+eSP8G+gITupdzRg',
    );
  });

  it('refuses a private key without repeating it', () => {
    const message = rejection(
      '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----',
    );
    expect(message).toMatch(/private key/);
    expect(message).not.toContain('b3BlbnNzaC1rZXktdjEAAAAA');
  });

  it('refuses an RSA key shorter than 2048 bits', () => {
    expect(rejection(RSA_1024)).toMatch(/2048 bits/);
  });

  it('refuses a body that is not the type its line declares', () => {
    const [, blob] = ED25519.split(' ');
    expect(rejection(`ssh-rsa ${blob}`)).toMatch(/does not match its type/);
  });

  it('refuses options, two lines and unknown types', () => {
    expect(rejection(`command="sh" ${ED25519}`)).toMatch(/accepts keys/);
    expect(rejection(`${ED25519}\n${ECDSA}`)).toMatch(/single line/);
    expect(rejection('ssh-dss AAAAB3NzaC1kc3MAAACBAP')).toMatch(/accepts keys/);
  });

  it('keeps a comment without control characters, and writes the line back whole', () => {
    const key = parsePublicKey(
      `${ED25519.split(' ').slice(0, 2).join(' ')} me\u0007 at home`,
    );
    expect(key.comment).toBe('me at home');
    expect(keyLineOf(key)).toBe(
      `${ED25519.split(' ').slice(0, 2).join(' ')} me at home`,
    );
  });
});

describe('a line of authorized_keys', () => {
  it('reads a key behind options and marks a fixed command as not a way in', () => {
    const cloud = authorizedKeyOf(
      `no-port-forwarding,command="echo 'Please login as the user \\"debian\\" rather than root.';sleep 10" ${RSA_2048}`,
    );
    expect(cloud?.usable).toBe(false);
    expect(cloud?.fingerprint).toBe(
      'SHA256:t00X4XIan2YFmXqZgy447wvOVHtLQ448WbZSyPWjZmM',
    );
    expect(authorizedKeyOf(`restrict,pty ${ED25519}`)?.usable).toBe(true);
  });

  it('is skipped when no valid key is on it', () => {
    expect(authorizedKeyOf('ssh-ed25519 not-base64!')).toBeUndefined();
    expect(authorizedKeyOf('# a comment')).toBeUndefined();
  });
});

describe('what the read script printed', () => {
  const out = (body: string) =>
    `banner\n${SSH_MARK.readStart}\n${body}\n${SSH_MARK.readEnd}\n`;

  it('becomes the server’s SSH state, each key once', () => {
    expect(
      parseSshRead(
        out(
          [
            'password on',
            'root yes',
            'dropins read',
            `key ${ED25519}`,
            `key ${ED25519}`,
            `key command="true" ${ECDSA}`,
          ].join('\n'),
        ),
      ),
    ).toEqual({
      passwordLogin: 'on',
      rootLogin: 'password',
      fluiRule: false,
      readsDropIns: true,
      throughControl: false,
      keys: [
        expect.objectContaining({ type: 'ssh-ed25519', usable: true }),
        expect.objectContaining({ type: 'ecdsa-sha2-nistp256', usable: false }),
      ],
    });
  });

  it('reads Flui’s rule and a root kept to keys', () => {
    expect(
      parseSshRead(out('password off\nroot prohibit-password\npolicy present')),
    ).toEqual(
      expect.objectContaining({
        passwordLogin: 'off',
        rootLogin: 'keys',
        fluiRule: true,
        keys: [],
      }),
    );
  });

  it('reads SSH kept to Flui’s control by the live firewall', () => {
    expect(parseSshRead(out('ssh through-control'))?.throughControl).toBe(true);
    expect(parseSshRead(out('ssh anything-else'))?.throughControl).toBe(false);
  });

  it('gives each key the last time it logged in, and ignores other logins', () => {
    const { fingerprint } = parsePublicKey(ED25519);
    const state = parseSshRead(
      out(
        [
          `key ${ED25519}`,
          `key ${ECDSA}`,
          `login 1797100500 ${fingerprint}`,
          `login 1797100000 ${fingerprint}`,
          'login 1797101000 SHA256:someoneElse',
          `login soon ${fingerprint}`,
        ].join('\n'),
      ),
    );
    expect(state?.keys.map((k) => k.lastLogin)).toEqual([
      new Date(1_797_100_500_000).toISOString(),
      undefined,
    ]);
  });

  it('is nothing when the script stopped before its end', () => {
    expect(
      parseSshRead(`${SSH_MARK.readStart}\npassword on\n`),
    ).toBeUndefined();
    expect(parseSshRead(SSH_MARK.notRoot)).toBeUndefined();
  });
});

describe('the sentence for a server that stopped short', () => {
  it('names the account Flui logs in as when it is not root', () => {
    expect(sshProblemOf(SSH_MARK.notRoot, 'debian')).toMatch(
      /as debian, not root/,
    );
  });

  it('carries sshd’s own complaint', () => {
    expect(
      sshProblemOf(`${SSH_MARK.invalid} line 3: Bad option\n`, 'root'),
    ).toMatch(/put everything back as it was: line 3: Bad option$/);
  });
});

describe('the login account', () => {
  it('goes into a script only when it is a plain name', () => {
    expect(isSafeUser('root')).toBe(true);
    expect(isSafeUser('deploy-user')).toBe(true);
    expect(isSafeUser("root'; rm -rf /")).toBe(false);
    expect(isSafeUser('$(id)')).toBe(false);
  });
});
