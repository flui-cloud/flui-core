import * as fs from 'node:fs';
import * as path from 'node:path';
import { Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import { noteRebuildStep } from '../../../lib/rebuild/rebuild-record';
import {
  parsePlatformKeyHex,
  platformKeyFingerprint,
} from 'src/modules/shared/encryption/platform-cipher';
import { openPlatformDump, writeSecureKeys } from '../../../lib/platform-dump';
import { ProfileManager } from '../../../lib/profile-manager';
import { fluiCommand } from '../../../lib/flui-command';
import {
  RESTORE_MANIFEST_FILE,
  restoreManifest,
} from '../../../lib/platform-apply/opened-backup';
import {
  CapturedClusterSecret,
  KeyBundleManifest,
  PLATFORM_IDENTITIES_VAR,
  checkDumpOpens,
  openKeyBundle,
  platformIdentities,
} from '../../../lib/platform-apply/sealed-backup';

export default class BackupPlatformRestore extends Command {
  static readonly description =
    'Open a platform backup with the key kept in your vault — or, when this ' +
    'machine is gone, the recovery copy. With --check it is opened in memory ' +
    'and nothing is written; --print-key prints only the encryption key a fresh ' +
    'installation is created with; otherwise everything a fresh installation ' +
    'needs is written out in plaintext.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> --bundle ./keybundle.age --dump ./flui-pg.dump.gz.enc --check',
    'FLUI_RESTORE_ENCRYPTION_KEY=$(<%= config.bin %> <%= command.id %> --bundle ./keybundle.age --print-key) flui env create',
    '<%= config.bin %> <%= command.id %> --bundle ./keybundle.age --dump ./flui-pg.dump.gz.enc --identity ./flui-staging-platform-recovery.age --out ./rebuild',
  ];

  static readonly flags = {
    bundle: Flags.string({
      required: true,
      description: 'Path to the age-sealed key bundle (keybundle.age)',
    }),
    dump: Flags.string({
      description:
        'Path to the encrypted control-plane dump (flui-pg.dump.gz.enc). Not needed with --print-key',
    }),
    identity: Flags.string({
      description:
        'Recovery copy written by `flui backup platform init`. Omit it to use the keys in your vault.',
    }),
    passphrase: Flags.string({
      description:
        'Passphrase of the recovery copy — your vault passphrase (prompted if omitted)',
    }),
    out: Flags.string({
      default: './flui-rebuild',
      description: 'Directory to write the decrypted material into',
    }),
    force: Flags.boolean({
      description: 'Overwrite an existing output directory',
    }),
    check: Flags.boolean({
      description:
        'Open the backup in memory to prove it can be read, and write nothing',
      exclusive: ['print-key', 'out', 'force'],
    }),
    'print-key': Flags.boolean({
      description:
        'Print only the encryption key the fresh installation is created with',
      exclusive: ['check', 'out', 'force'],
    }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(BackupPlatformRestore);

    if (!flags['print-key'] && !flags.dump) {
      this.error('Pass the encrypted control-plane dump with --dump.');
    }
    const outDir = path.resolve(flags.out);
    if (
      !flags.check &&
      !flags['print-key'] &&
      fs.existsSync(outDir) &&
      !flags.force
    ) {
      this.error(
        `${outDir} already exists. Pass --force to overwrite, or pick another --out.`,
      );
    }

    let manifest: KeyBundleManifest;
    try {
      const identities = await platformIdentities({
        identityFile: flags.identity,
        passphrase: flags.passphrase,
        profile: ProfileManager.getActiveProfile(),
        promptOut: flags['print-key'] ? process.stderr : undefined,
      });
      manifest = await openKeyBundle(identities, flags.bundle);
    } catch (err) {
      this.error((err as Error).message);
    }

    if (flags['print-key']) {
      process.stdout.write(`${manifest.encryptionKey}\n`);
      return;
    }

    const dumpPath = flags.dump as string;
    if (flags.check) {
      const fromVault =
        !flags.identity && !process.env[PLATFORM_IDENTITIES_VAR];
      this.check(manifest, flags.bundle, dumpPath, fromVault);
      return;
    }

    const sql = this.decryptDump(
      fs.readFileSync(dumpPath),
      Buffer.from(manifest.dek, 'hex'),
    );

    fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
    const sqlPath = path.join(outDir, 'flui-control-plane.sql');
    fs.writeFileSync(sqlPath, sql, { mode: 0o600 });

    const envPath = this.writeInstallKeys(outDir, manifest);
    const retirePath = this.writeRetireSql(outDir, manifest);
    const manifestPath = path.join(outDir, RESTORE_MANIFEST_FILE);
    fs.writeFileSync(
      manifestPath,
      JSON.stringify(restoreManifest(manifest), null, 2),
      { mode: 0o600 },
    );
    const written = [sqlPath, envPath, retirePath, manifestPath];
    noteRebuildStep('open', {
      dir: outDir,
      installation: manifest.masterEnvId,
      takenAt: manifest.createdAt,
      fingerprint: platformKeyFingerprint(
        parsePlatformKeyHex(manifest.encryptionKey),
      ),
    });

    const secrets = manifest.clusterSecrets ?? [];
    if (secrets.length) {
      const secretsPath = path.join(outDir, 'cluster-secrets.json');
      fs.writeFileSync(secretsPath, JSON.stringify(secrets, null, 2), {
        mode: 0o600,
      });
      written.push(secretsPath);
    }

    written.push(...this.writeSshCa(outDir, manifest));

    const secureKeys = manifest.secureKeys ?? [];
    if (secureKeys.length) {
      try {
        writeSecureKeys(outDir, secureKeys);
      } catch (err) {
        this.error((err as Error).message);
      }
      written.push(path.join(outDir, 'secure-keys'));
    }

    this.report(manifest, outDir, written, secrets);
  }

  private check(
    manifest: KeyBundleManifest,
    bundlePath: string,
    dumpPath: string,
    fromVault: boolean,
  ): void {
    let bytes: number;
    try {
      bytes = checkDumpOpens(manifest, dumpPath);
    } catch (err) {
      this.error((err as Error).message);
    }
    noteRebuildStep('open', {
      installation: manifest.masterEnvId,
      takenAt: manifest.createdAt,
      fingerprint: platformKeyFingerprint(
        parsePlatformKeyHex(manifest.encryptionKey),
      ),
      bundle: path.resolve(bundlePath),
      dump: path.resolve(dumpPath),
      ...(fromVault ? { keyProfile: ProfileManager.getActiveProfile() } : {}),
    });
    this.log('');
    this.log(
      `   ${chalk.green('✔')} The platform backup of ${chalk.bold(manifest.masterEnvId)} opens with your key`,
    );
    this.log(`   ${chalk.dim('taken')} ${manifest.createdAt}`);
    this.log(
      `   ${chalk.dim('key fingerprint')} ${manifest.encryptionKeyFingerprint}`,
    );
    const opened = chalk.dim(`(${Math.round(bytes / 1024)} KiB once opened)`);
    this.log(
      `   ${chalk.dim('databases')} ${manifest.databases.join(', ') || '—'} ${opened}`,
    );
    this.log(chalk.dim('   Nothing was written to disk.'));
    this.log('');
  }

  private writeInstallKeys(
    outDir: string,
    manifest: KeyBundleManifest,
  ): string {
    const envPath = path.join(outDir, 'install-keys.env');
    const envLines = [
      '# Give these to the fresh installation before it boots.',
      '# Without them the restored database loads and every encrypted column',
      '# — provider tokens, kubeconfigs, SSH keys, app secrets — is unreadable.',
      '#',
      `# Export this one, then run \`${fluiCommand('env create')}\`:`,
      `FLUI_RESTORE_ENCRYPTION_KEY=${manifest.encryptionKey}`,
    ];
    if (manifest.sshKeyEncryptionKey) {
      envLines.push(
        '#',
        '# These are minted inside the cluster and cannot be passed to `env create`.',
        `# \`${fluiCommand('backup platform apply')}\` puts them back after the install.`,
        `SSH_KEY_ENCRYPTION_KEY=${manifest.sshKeyEncryptionKey}`,
      );
    }
    if (manifest.zitadelPat) {
      envLines.push(`ZITADEL_SERVICE_ACCOUNT_PAT=${manifest.zitadelPat}`);
    }
    fs.writeFileSync(envPath, envLines.join('\n') + '\n', { mode: 0o600 });
    return envPath;
  }

  private writeRetireSql(outDir: string, manifest: KeyBundleManifest): string {
    const retirePath = path.join(outDir, 'retire-old-control-row.sql');
    fs.writeFileSync(
      retirePath,
      [
        '-- Run AFTER loading flui-control-plane.sql.',
        '-- Retires the control-cluster row of the installation this backup came',
        '-- from: the machine it names no longer exists. Soft-delete rather than',
        '-- DELETE, so applications that still reference it keep their history.',
        `UPDATE infrastructure_clusters`,
        `   SET "deletedAt" = now(), status = 'deleted'`,
        ` WHERE id = '${manifest.masterEnvId}';`,
        '',
      ].join('\n'),
      { mode: 0o600 },
    );
    return retirePath;
  }

  private writeSshCa(outDir: string, manifest: KeyBundleManifest): string[] {
    if (!manifest.sshCa?.privateKey) return [];
    const caPath = path.join(outDir, 'ssh-ca');
    fs.writeFileSync(caPath, manifest.sshCa.privateKey, { mode: 0o600 });
    const written = [caPath];
    if (manifest.sshCa.publicKey) {
      fs.writeFileSync(`${caPath}.pub`, manifest.sshCa.publicKey, {
        mode: 0o644,
      });
      written.push(`${caPath}.pub`);
    }
    return written;
  }

  private decryptDump(framed: Buffer, dek: Buffer): Buffer {
    try {
      return openPlatformDump(framed, dek);
    } catch (err) {
      this.error((err as Error).message);
    }
  }

  private report(
    manifest: KeyBundleManifest,
    outDir: string,
    written: string[],
    secrets: CapturedClusterSecret[],
  ): void {
    this.log('');
    this.log(
      `   ${chalk.green('✔')} Opened the platform backup of ${chalk.bold(manifest.masterEnvId)}`,
    );
    this.log(`   ${chalk.dim('taken')} ${manifest.createdAt}`);
    this.log(
      `   ${chalk.dim('key fingerprint')} ${manifest.encryptionKeyFingerprint}`,
    );
    this.log(
      `   ${chalk.dim('databases')} ${manifest.databases.join(', ') || '—'}`,
    );
    this.log('');
    this.log(`   ${chalk.bold('Written to')} ${outDir}`);
    for (const f of written)
      this.log(`     ${chalk.dim('·')} ${path.basename(f)}`);
    this.log('');

    const hasMasterkey = secrets.some(
      (s) => s.name === 'zitadel-secrets' && s.data.masterkey,
    );
    if (manifest.zitadelCovered && !hasMasterkey) {
      this.log(
        chalk.red(
          '   ⚠  This bundle carries no Zitadel masterkey. The Zitadel database will\n' +
            '      restore but cannot be decrypted: every user and OIDC client is lost.\n' +
            '      Recover in local-auth mode, or rebuild identity from scratch.',
        ),
      );
      this.log('');
    }
    if (manifest.insecureDefaults?.length) {
      this.log(
        chalk.yellow(
          `   ⚠  Recorded weaknesses at backup time: ${manifest.insecureDefaults.join(', ')}`,
        ),
      );
      this.log('');
    }

    const inside = path.relative(process.cwd(), outDir);
    const from = inside.startsWith('..') ? outDir : inside || '.';
    const exportKey = chalk.cyan(
      `export $(grep FLUI_RESTORE_ENCRYPTION_KEY ${from}/install-keys.env)`,
    );
    const apply = chalk.cyan(
      `${fluiCommand('backup platform apply')} --from ${from}`,
    );
    const steps = [
      `create the fresh installation with the original key: ${exportKey}, then ${chalk.cyan(fluiCommand('env create'))}`,
      `turn it into this one: ${apply}`,
      ...(manifest.secureKeys?.length
        ? [
            `put the files of ${chalk.cyan('secure-keys/')} into the API's key directory (/secure/keys), keeping their permissions`,
          ]
        : []),
      `sign in as this installation's administrator: ${chalk.cyan(fluiCommand('auth login'))}`,
      `bring back the applications that ran on the old control cluster: ${chalk.cyan(fluiCommand('cluster rebuild-control --plan'))}, then without ${chalk.cyan('--plan')}`,
    ];
    this.log(`   ${chalk.bold('Next')}:`);
    steps.forEach((step, i) => this.log(`     ${i + 1}. ${step}`));
    this.log('');
    this.log(
      chalk.dim(
        '   The full procedure, including why each step is needed, is the cold-rebuild\n' +
          '   runbook: https://docs.flui.cloud/tasks/rebuild-the-control-plane/',
      ),
    );
    this.log('');
    this.log(
      chalk.yellow(
        `   Everything in ${path.basename(outDir)} is plaintext key material. Delete it when done.`,
      ),
    );
    this.log('');
  }
}
