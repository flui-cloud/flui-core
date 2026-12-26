import { Command, Flags } from '@oclif/core';
import { RebuildJournal } from '../../lib/rebuild/rebuild-record';
import * as http from 'node:http';
import * as crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import chalk from 'chalk';
import { ConfigStorage } from '../../lib/config-storage';
import { ProfileManager } from '../../lib/profile-manager';
import { openProfileKey } from '../../lib/vault/open-profile-key';
import { VaultNotInitialisedError } from '../../lib/vault/vault-file';
import { fluiCommand } from '../../lib/flui-command';
import { ApiClient } from '../../lib/api-client';
import {
  CertificateTrust,
  hostOf,
  refusalToSignIn,
} from '../../lib/certificate-trust';
import { SandboxClient } from '../../lib/sandbox-client';
import {
  TRIAL_NOTICE_PREFERENCE,
  trialLine,
  trialNeedsNotice,
  trialNoticeDue,
} from '../../lib/trial-notice';
import {
  NO_VISITOR_ENTRANCE,
  admitCliVisitor,
  mintVisitorKey,
} from '../../lib/visitor-login';
import {
  INSTALL_FLUI_URL,
  clearVisitorSession,
  markVisitorSession,
} from '../../lib/visitor-session';

// Must match FLUI_CLI_CALLBACK_PORTS in oidc-bootstrap.service.ts
const CALLBACK_PORTS = [8899, 8900, 8901, 8902, 8910];

const LOGIN_TIMEOUT_MS = 120_000;

interface AuthConfig {
  authMode: string;
  issuer?: string;
  cliClientId?: string;
  visitorCliClientId?: string;
}

interface TokenResponse {
  access_token: string;
  id_token?: string;
  token_type: string;
  expires_in?: number;
}

function base64url(buf: Buffer): string {
  return buf
    .toString('base64')
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
}

function generatePkce(): { verifier: string; challenge: string } {
  const verifier = base64url(crypto.randomBytes(32));
  const challenge = base64url(
    crypto.createHash('sha256').update(verifier).digest(),
  );
  return { verifier, challenge };
}

function generateState(): string {
  return crypto.randomBytes(16).toString('hex');
}

function tryListen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = http.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => {
      server.close(() => resolve(true));
    });
  });
}

async function findFreePort(ports: number[]): Promise<number> {
  for (const port of ports) {
    if (await tryListen(port)) return port;
  }
  throw new Error('No free port available in range');
}

function openBrowser(url: string): boolean {
  let cmd: string;
  let args: string[];
  if (process.platform === 'darwin') {
    cmd = 'open';
    args = [url];
  } else if (process.platform === 'win32') {
    cmd = 'cmd';
    args = ['/c', 'start', '', url];
  } else {
    cmd = 'xdg-open';
    args = [url];
  }
  try {
    execFile(cmd, args, () => undefined);
    return true;
  } catch {
    return false;
  }
}

function waitForCallback(
  port: number,
  expectedState: string,
): Promise<{ code: string }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      server.close();
      reject(new Error(`Login timed out after ${LOGIN_TIMEOUT_MS / 1000}s`));
    }, LOGIN_TIMEOUT_MS);

    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', `http://localhost:${port}`);
      if (url.pathname !== '/callback') {
        res.writeHead(404);
        res.end();
        return;
      }

      const code = url.searchParams.get('code');
      const state = url.searchParams.get('state');
      const error = url.searchParams.get('error');

      const html = (title: string, body: string) =>
        `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${title}</title><style>body{font-family:sans-serif;max-width:480px;margin:80px auto;text-align:center}</style></head><body>${body}</body></html>`;

      if (error) {
        res.writeHead(400, { 'Content-Type': 'text/html' });
        res.end(
          html(
            'Login failed',
            `<h2>Login failed</h2><p>${error}</p><p>You can close this tab.</p>`,
          ),
        );
        clearTimeout(timer);
        server.close();
        reject(new Error(`Authorization error: ${error}`));
        return;
      }

      if (!code || state !== expectedState) {
        res.writeHead(400, { 'Content-Type': 'text/html' });
        res.end(
          html(
            'Invalid request',
            '<h2>Invalid callback</h2><p>State mismatch or missing code.</p>',
          ),
        );
        clearTimeout(timer);
        server.close();
        reject(new Error('Invalid callback: state mismatch or missing code'));
        return;
      }

      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(
        html(
          'Login successful',
          '<h2>Login successful</h2><p>Authentication complete. You can close this tab and return to the terminal.</p>',
        ),
      );
      clearTimeout(timer);
      server.close(() => resolve({ code }));
    });

    server.listen(port, '127.0.0.1');
  });
}

async function exchangeCode(
  issuer: string,
  clientId: string,
  code: string,
  verifier: string,
  redirectUri: string,
): Promise<TokenResponse> {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    code_verifier: verifier,
    redirect_uri: redirectUri,
    client_id: clientId,
  });

  const res = await fetch(`${issuer}/oauth/v2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });

  const data = (await res.json()) as Record<string, unknown>;
  if (!res.ok) {
    throw new Error(
      `Token exchange failed: ${data['error_description'] ?? data['error'] ?? res.status}`,
    );
  }
  return data as unknown as TokenResponse;
}

interface AuthorizeUrlInput {
  issuer: string;
  clientId: string;
  redirectUri: string;
  loginHint: string | null;
  prompt: string | undefined;
  challenge: string;
  state: string;
}

function buildAuthorizeUrl(input: AuthorizeUrlInput): string {
  const { issuer, clientId, redirectUri, loginHint, prompt } = input;
  return (
    `${issuer}/oauth/v2/authorize` +
    `?client_id=${encodeURIComponent(clientId)}` +
    `&redirect_uri=${encodeURIComponent(redirectUri)}` +
    `&response_type=code` +
    `&scope=${encodeURIComponent('openid profile email')}` +
    (loginHint ? `&login_hint=${encodeURIComponent(loginHint)}` : '') +
    (prompt && !loginHint ? `&prompt=${encodeURIComponent(prompt)}` : '') +
    `&code_challenge=${input.challenge}` +
    `&code_challenge_method=S256` +
    `&state=${input.state}`
  );
}

export default class AuthLogin extends Command {
  static readonly description =
    'Log in to Flui via OIDC (browser-based). Opens a browser for authentication, ' +
    'exchanges the code for tokens, generates a long-lived API key, and saves it to the active profile.';

  static readonly aliases = ['login'];

  static readonly examples = [
    '<%= config.bin %> <%= command.id %>',
    '<%= config.bin %> <%= command.id %> --try',
    '<%= config.bin %> <%= command.id %> --headless',
    '<%= config.bin %> <%= command.id %> --profile staging',
  ];

  static readonly flags = {
    try: Flags.boolean({
      description:
        'Look around the demo as a visitor, with no account: read-only, and the key ends when the visit does',
      default: false,
    }),
    headless: Flags.boolean({
      description:
        'Print the authorization URL instead of opening a browser (useful in SSH sessions)',
      default: false,
    }),
    profile: Flags.string({
      description: 'Profile to save credentials into (default: active profile)',
    }),
    'key-name': Flags.string({
      description: 'Name for the generated API key',
      default: 'cli',
    }),
    'allow-unverified-certificate': Flags.boolean({
      description:
        'Sign in although the certificate of the installation does not verify: only for your own, while its certificate is not issued yet',
      default: false,
    }),
    prompt: Flags.string({
      description:
        "OIDC prompt. 'select_account' (default) shows the account picker so you confirm or switch user before minting an API key; 'login' forces re-authentication; '' reuses the current SSO session silently.",
      default: 'select_account',
    }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(AuthLogin);

    const profile = flags.profile ?? ProfileManager.getActiveProfile();
    const storage = new ConfigStorage(profile);
    const apiUrl = storage.getApiUrlOrThrow();

    this.log(chalk.dim(`Profile: ${profile}  API: ${apiUrl}`));

    await this.assertCanKeepTheKey(storage, profile);

    const unverified = flags['allow-unverified-certificate'];
    await this.assertCertificate(apiUrl, unverified);

    // 1. Fetch auth config from API
    const config = await this.fetchAuthConfig(apiUrl);
    const { issuer, clientId: cliClientId } = this.oidcClient(
      config,
      flags.try,
    );
    await this.assertCertificate(issuer, unverified);
    const loginHint = flags.try ? await this.admitVisitor(apiUrl) : null;

    // 2. PKCE + state
    const { verifier, challenge } = generatePkce();
    const state = generateState();
    const port = await findFreePort(CALLBACK_PORTS).catch(
      () => CALLBACK_PORTS[0],
    );
    const redirectUri = `http://localhost:${port}/callback`;

    const authUrl = buildAuthorizeUrl({
      issuer,
      clientId: cliClientId,
      redirectUri,
      loginHint,
      prompt: flags.prompt,
      challenge,
      state,
    });

    // 3. Open browser or print URL
    this.log('');
    if (flags.headless) {
      this.log(chalk.bold('Open this URL in your browser:'));
      this.log(chalk.cyan(authUrl));
    } else {
      this.log(chalk.bold('Opening browser for login…'));
      this.log(
        chalk.dim(`If it doesn't open automatically, visit:\n${authUrl}`),
      );
      openBrowser(authUrl);
    }
    this.log('');
    this.log(
      chalk.dim(
        `Waiting for callback on http://localhost:${port}/callback (${LOGIN_TIMEOUT_MS / 1000}s timeout)…`,
      ),
    );

    // 4. Wait for redirect
    let code: string;
    try {
      ({ code } = await waitForCallback(port, state));
    } catch (e) {
      this.error((e as Error).message, { exit: 1 });
    }

    this.log(chalk.dim('Authorization code received. Exchanging for tokens…'));

    // 5. Exchange code → access_token
    let tokens: TokenResponse;
    try {
      tokens = await exchangeCode(
        issuer,
        cliClientId,
        code,
        verifier,
        redirectUri,
      );
    } catch (e) {
      this.error((e as Error).message, { exit: 1 });
    }

    this.log(chalk.dim('Token obtained. Generating API key…'));

    if (flags.try) {
      await this.finishVisit(
        storage,
        profile,
        apiUrl,
        tokens.access_token,
        flags['key-name'],
      );
      return;
    }

    // 6. Generate long-lived Flui API key
    let apiKey: { id: string; name: string; key: string };
    try {
      const res = await fetch(`${apiUrl}/auth/api-keys`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokens.access_token}`,
          'Content-Type': 'application/json',
        },
        // Said out loud, and without asking: this key IS the person's session,
        // and full weight is what `flui login` means. The API stopped reading
        // an empty request as this, so omitting it here would
        // break the login rather than narrow it.
        body: JSON.stringify({ name: flags['key-name'], unscoped: true }),
      });
      const body = (await res.json()) as Record<string, unknown>;
      if (!res.ok) {
        throw new Error((body['message'] as string) ?? `HTTP ${res.status}`);
      }
      apiKey = body as typeof apiKey;
    } catch (e) {
      this.error(`Failed to generate API key: ${(e as Error).message}`, {
        exit: 1,
      });
    }

    // 7. Save to profile
    storage.setApiKey(apiKey.key);
    clearVisitorSession(storage);

    this.log('');
    noteRebuildLogin();
    this.log(chalk.green('✔ Login successful'));
    this.log(`  ${chalk.bold('Profile:')}  ${profile}`);
    this.log(`  ${chalk.bold('Key ID:')}   ${apiKey.id}`);
    this.log(`  ${chalk.bold('Key name:')} ${apiKey.name}`);
    this.log('');
    this.log(
      chalk.dim(
        'Your API key is saved. All CLI commands and scripts will use it automatically.',
      ),
    );
    this.log(
      chalk.dim(
        `To rotate: run '${fluiCommand('login', profile)}' again or '${fluiCommand('auth generate-api-key', profile)}'.`,
      ),
    );
    await this.noticeTrial(storage, apiUrl, apiKey.key);
  }

  private async noticeTrial(
    storage: ConfigStorage,
    apiUrl: string,
    key: string,
  ): Promise<void> {
    try {
      const session = await new SandboxClient(
        new ApiClient({ baseUrl: apiUrl, apiKey: key }),
      ).session();
      const trial = session?.trial;
      if (!trialNeedsNotice(trial)) return;
      const shown = storage.getPreference<string>(TRIAL_NOTICE_PREFERENCE);
      if (!trialNoticeDue(shown)) return;
      const line = trialLine(trial);
      if (!line) return;
      this.log('');
      this.log(chalk.yellow(line));
      storage.setPreference(
        TRIAL_NOTICE_PREFERENCE,
        new Date().toISOString().slice(0, 10),
      );
    } catch {
      // A login that worked is not undone by a notice that could not be read.
    }
  }

  /**
   * Before the browser opens: a sign-in whose key cannot be saved is lost. On a
   * new computer, in a terminal, the vault is made here.
   */
  private async assertCanKeepTheKey(
    storage: ConfigStorage,
    profile: string,
  ): Promise<void> {
    try {
      storage.assertCanKeepSecrets();
    } catch (error) {
      if (error instanceof VaultNotInitialisedError && process.stdin.isTTY) {
        this.log(
          '\nFlui keeps the key of this sign-in in a vault on this computer.',
        );
        await this.config.runCommand('vault:init');
        await openProfileKey(profile);
        storage.assertCanKeepSecrets();
        return;
      }
      this.error(error instanceof Error ? error.message : String(error), {
        exit: 1,
      });
    }
  }

  private async assertCertificate(url: string, allow: boolean): Promise<void> {
    const refusal = await refusalToSignIn(url, { allowUnverified: allow });
    if (refusal) this.error(refusal, { exit: 1 });
    const host = hostOf(url);
    // Native fetch ignores https.Agent: this is the only way to reach an
    // installation whose certificate is not issued yet.
    if (host && !new CertificateTrust().mustVerify(host)) {
      process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    }
  }

  private async fetchAuthConfig(apiUrl: string): Promise<AuthConfig> {
    let config: AuthConfig;
    try {
      const res = await fetch(`${apiUrl}/auth/config`);
      if (!res.ok) {
        this.error(
          `GET ${apiUrl}/auth/config returned ${res.status}.\n` +
            `Make sure the Flui API is up to date and the endpoint is available.`,
          { exit: 1 },
        );
      }
      config = (await res.json()) as AuthConfig;
    } catch (e) {
      this.error(`Cannot reach API at ${apiUrl}: ${(e as Error).message}`, {
        exit: 1,
      });
    }

    if (config.authMode !== 'oidc') {
      this.error(
        `Auth mode is "${config.authMode ?? 'unknown'}". Browser login is only available in OIDC mode.\n` +
          `In local mode use your API key or JWT directly.`,
        { exit: 1 },
      );
    }
    return config;
  }

  private oidcClient(
    config: AuthConfig,
    visitor: boolean,
  ): { issuer: string; clientId: string } {
    if (visitor && (!config.issuer || !config.visitorCliClientId)) {
      this.error(NO_VISITOR_ENTRANCE, { exit: 1 });
    }

    if (!visitor && (!config.issuer || !config.cliClientId)) {
      this.error(
        'OIDC CLI app not provisioned yet.\n' +
          'Ask your admin to call: POST /api/v1/auth/provision-cli-app',
        { exit: 1 },
      );
    }

    return {
      issuer: config.issuer as string,
      clientId: (visitor
        ? config.visitorCliClientId
        : config.cliClientId) as string,
    };
  }

  private async admitVisitor(apiUrl: string): Promise<string> {
    try {
      return await admitCliVisitor(apiUrl);
    } catch (e) {
      this.error(`Cannot start a visit: ${(e as Error).message}`, {
        exit: 1,
      });
    }
  }

  private async finishVisit(
    storage: ConfigStorage,
    profile: string,
    apiUrl: string,
    accessToken: string,
    keyName: string,
  ): Promise<void> {
    let key: Awaited<ReturnType<typeof mintVisitorKey>>;
    try {
      key = await mintVisitorKey(apiUrl, accessToken, keyName);
    } catch (e) {
      this.error(`Failed to generate API key: ${(e as Error).message}`, {
        exit: 1,
      });
    }
    storage.setApiKey(key.key);
    markVisitorSession(storage, key.expiresAt);

    this.log('');
    this.log(chalk.green('✔ You are in as a visitor'));
    this.log(`  ${chalk.bold('Profile:')}  ${profile}`);
    this.log(`  ${chalk.bold('Key ID:')}   ${key.id}`);
    this.log(`  ${chalk.bold('Access:')}   ${key.groups.join(', ')}`);
    if (key.expiresAt) {
      this.log(
        `  ${chalk.bold('Ends:')}     ${new Date(key.expiresAt).toLocaleString()}`,
      );
    }
    this.log('');
    this.log(
      chalk.dim(
        `Look around with any read command. This demo is read-only: install Flui on your own server for the full experience: ${INSTALL_FLUI_URL}`,
      ),
    );
  }
}

/** Signing in after `apply` is the step that hands the CLI to the rebuilt installation. */
function noteRebuildLogin(): void {
  try {
    const journal = new RebuildJournal();
    if (journal.active()?.steps.apply) journal.note('login');
  } catch {
    /* the rebuild record is a cache */
  }
}
