import { Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import { noteRebuildStep } from '../../../lib/rebuild/rebuild-record';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import ora, { type Ora } from 'ora';
import { BackupClient } from '../../../lib/backup-client';
import { printContextBanner } from '../../../lib/context-banner';
import { fluiCommand } from '../../../lib/flui-command';
import { promptMaskedInput } from '../../../lib/prompts';
import {
  bucketStorageKeys,
  StorageKeys,
} from '../../../lib/bucket-storage-keys';
import { ConfigStorage } from '../../../lib/config-storage';
import { platformKeys } from '../../../lib/platform-apply/sealed-backup';
import { ProfileManager } from '../../../lib/profile-manager';
import {
  openStorageAccess,
  placeOf,
} from '../../../lib/vault/kept-storage-access';
import {
  completeBackups,
  pickBackup,
  regionFromEndpoint,
} from '../../../lib/platform-backup-objects';
import { GenericS3Backend } from 'src/modules/storage/implementations/generic-s3.backend';
import { StorageBackendProvider } from 'src/modules/storage/enums/storage-backend-provider.enum';
import { StorageBackendCredentials } from 'src/modules/storage/interfaces/backup-storage-backend.interface';
import { trimSlashes } from 'src/modules/backups/utils/destination-layout.util';

interface BackupLinks {
  jobId: string;
  createdAt: string;
  installation?: string;
  files: Array<{ kind: string; name: string; url: string; sizeBytes: number }>;
}

const LINK_TTL_SECONDS = 900;

export default class BackupPlatformDownload extends Command {
  static readonly description =
    'Fetch the two files of a platform backup — the key bundle and the control-plane dump — to open them with `flui backup platform restore`. Flui hands out short-lived links, so the storage credentials never leave the API. The files stay sealed to your key. ' +
    'When the installation is gone, --bucket reads the backup straight from the bucket instead, with the keys of the bucket: FLUI_STORAGE_ACCESS_KEY and FLUI_STORAGE_SECRET_KEY when both are set, otherwise the ones your vault keeps for it, otherwise, for a Scaleway bucket, the Scaleway key stored in the profile (`flui config set scaleway`); asked for when none has them.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %>',
    '<%= config.bin %> <%= command.id %> --job <backup-job-id> --out ./rebuild-input',
    '<%= config.bin %> <%= command.id %> --bucket <bucket> --endpoint https://<object-storage-endpoint> --out ./rebuild-input',
  ];

  static readonly flags = {
    job: Flags.string({
      description:
        'The backup job to fetch. Defaults to the newest. With --bucket, the timestamp of the run as the bucket names it.',
    }),
    out: Flags.string({
      description:
        'Directory to write into (default: ./flui-platform-backup-<job>)',
    }),
    force: Flags.boolean({
      default: false,
      description: 'Overwrite files already in --out',
    }),
    json: Flags.boolean({ default: false }),
    bucket: Flags.string({
      description:
        'Read from this bucket directly, without the installation: for when it is gone',
    }),
    endpoint: Flags.string({
      description: 'Object storage endpoint of --bucket',
      dependsOn: ['bucket'],
    }),
    region: Flags.string({
      description:
        'Signing region of --endpoint, when it cannot be told from the address',
      dependsOn: ['bucket'],
    }),
    prefix: Flags.string({
      description:
        'Path prefix the backup destination writes under. Without it, the whole bucket is searched',
      dependsOn: ['bucket'],
    }),
    installation: Flags.string({
      description:
        'Installation (control cluster id) whose backup to fetch, when the bucket holds several',
      dependsOn: ['bucket'],
    }),
  };

  private async fetchAll(
    files: Array<{
      kind: string;
      name: string;
      url: string;
      sizeBytes: number;
    }>,
    outDir: string,
    force: boolean,
    spinner: Ora | null,
  ): Promise<Array<{ kind: string; path: string; bytes: number }>> {
    const written: Array<{ kind: string; path: string; bytes: number }> = [];
    for (const file of files) {
      const target = path.join(outDir, path.basename(file.name));
      if (fs.existsSync(target) && !force) {
        throw new Error(
          `${target} already exists. Pass --force to overwrite, or pick another --out.`,
        );
      }
      if (spinner) spinner.text = `Fetching ${file.name}...`;
      const bytes = await this.fetchTo(file.url, target);
      if (file.sizeBytes > 0 && bytes !== file.sizeBytes) {
        throw new Error(
          `${file.name}: got ${bytes} bytes, the backup recorded ${file.sizeBytes}.`,
        );
      }
      written.push({ kind: file.kind, path: target, bytes });
    }
    return written;
  }

  private noteFound(
    flags: { bucket?: string; endpoint?: string },
    links: { createdAt: string; installation?: string | null },
    written: Array<{ kind: string; path: string }>,
  ): void {
    noteRebuildStep(
      'find',
      {
        bucket: flags.bucket ?? '',
        endpoint: flags.endpoint ?? '',
        installation: links.installation ?? '',
        takenAt: links.createdAt,
        bundle: written.find((w) => w.kind === 'keys')?.path ?? '',
        dump: written.find((w) => w.kind === 'db')?.path ?? '',
      },
      { opens: true },
    );
  }

  async run(): Promise<void> {
    const { flags } = await this.parse(BackupPlatformDownload);
    if (!flags.json) printContextBanner();

    const storageKeys = flags.bucket
      ? await this.storageKeys(flags.bucket, flags.endpoint)
      : null;
    const spinner = flags.json ? null : ora('Asking for the links...').start();
    try {
      const links = storageKeys
        ? await this.linksFromBucket(flags, storageKeys)
        : await BackupClient.fromConfig().platformBackupLinks(flags.job);
      const outDir = path.resolve(
        flags.out ?? `flui-platform-backup-${links.jobId.slice(0, 8)}`,
      );
      fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });

      const written = await this.fetchAll(
        links.files,
        outDir,
        flags.force,
        spinner,
      );
      spinner?.stop();
      if (flags.bucket) this.noteFound(flags, links, written);

      if (flags.json) {
        this.log(
          JSON.stringify(
            { jobId: links.jobId, createdAt: links.createdAt, files: written },
            null,
            2,
          ),
        );
        return;
      }
      this.report(links.jobId, links.createdAt, written);
    } catch (error) {
      spinner?.fail('Could not fetch the platform backup');
      this.error((error as Error).message, { exit: 1 });
    }
  }

  private async storageKeys(
    bucket: string,
    endpoint?: string,
  ): Promise<StorageKeys> {
    if (!endpoint) {
      this.error('--bucket needs the object storage --endpoint too.', {
        exit: 1,
      });
    }
    return bucketStorageKeys(endpoint, {
      env: process.env,
      keptInVault: async () => this.keptFor(bucket, endpoint),
      scalewayKeyInProfile: () =>
        new ConfigStorage().getCredentials(
          'scaleway',
        ) as Partial<StorageKeys> | null,
      ask: promptMaskedInput,
      say: (line) => this.log(chalk.dim(line)),
    });
  }

  /** Nothing when the vault is closed or never knew this bucket. */
  private async keptFor(
    bucket: string,
    endpoint: string,
  ): Promise<StorageKeys | null> {
    try {
      const { identities, storage } = await platformKeys({
        profile: ProfileManager.getActiveProfile(),
      });
      if (!storage) return null;
      const places = await openStorageAccess(identities, storage);
      return placeOf(places, { bucket, endpoint }) ?? null;
    } catch {
      return null;
    }
  }

  private async linksFromBucket(
    flags: {
      bucket?: string;
      endpoint?: string;
      region?: string;
      prefix?: string;
      installation?: string;
      job?: string;
    },
    storageKeys: StorageKeys,
  ): Promise<BackupLinks> {
    if (!flags.endpoint) {
      throw new Error('--bucket needs the object storage --endpoint too.');
    }
    const endpoint = /^https?:\/\//.test(flags.endpoint)
      ? flags.endpoint
      : `https://${flags.endpoint}`;
    const region = flags.region ?? regionFromEndpoint(endpoint);
    if (!region) {
      throw new Error(
        `Cannot tell the signing region of ${endpoint}; pass it with --region.`,
      );
    }
    const creds: StorageBackendCredentials = {
      provider: StorageBackendProvider.GENERIC_S3,
      endpoint,
      region,
      bucket: flags.bucket as string,
      ...storageKeys,
    };
    const storage = new GenericS3Backend();
    const root = trimSlashes(flags.prefix);
    const listAll = async (prefix: string): Promise<string[]> => {
      const keys: string[] = [];
      let token: string | undefined;
      do {
        const page = await storage.listObjects(creds, prefix, token);
        keys.push(...page.keys);
        token = page.hasMore ? page.continuationToken : undefined;
      } while (token);
      return keys;
    };
    let keys = await listAll(root ? `${root}/platform/` : 'platform/');
    if (!root && completeBackups(keys).length === 0) keys = await listAll('');

    const run = pickBackup(completeBackups(keys), {
      installation: flags.installation,
      stamp: flags.job,
    });
    const link = (key: string) =>
      storage.presignDownload(creds, key, LINK_TTL_SECONDS);
    return {
      jobId: `${run.installation.slice(0, 8)}-${run.stamp}`,
      createdAt: run.stamp,
      installation: run.installation,
      files: [
        {
          kind: 'keys',
          name: run.bundleKey,
          url: await link(run.bundleKey),
          sizeBytes: 0,
        },
        {
          kind: 'db',
          name: run.dumpKey,
          url: await link(run.dumpKey),
          sizeBytes: 0,
        },
      ],
    };
  }

  private async fetchTo(url: string, target: string): Promise<number> {
    const response = await fetch(url);
    if (!response.ok || !response.body) {
      throw new Error(
        `The storage answered ${response.status} for ${path.basename(target)}.`,
      );
    }
    await pipeline(
      Readable.fromWeb(response.body as never),
      fs.createWriteStream(target, { mode: 0o600 }),
    );
    return fs.statSync(target).size;
  }

  private report(
    jobId: string,
    createdAt: string,
    written: Array<{ kind: string; path: string; bytes: number }>,
  ): void {
    const bundle = written.find((w) => w.kind === 'keys');
    const dump = written.find((w) => w.kind === 'db');
    this.log('');
    const taken = `taken ${createdAt}`;
    this.log(
      `   ${chalk.green('✔')} Platform backup ${chalk.bold(jobId.slice(0, 8))} ${chalk.dim(taken)}`,
    );
    for (const w of written) {
      const size = `(${w.bytes} bytes)`;
      this.log(`     ${w.path} ${chalk.dim(size)}`);
    }
    this.log('');
    this.log(`   ${chalk.bold('Open it with')}`);
    this.log(
      `     ${fluiCommand('backup platform restore')} --bundle ${bundle?.path} --dump ${dump?.path}`,
    );
    this.log('');
  }
}
