import { Args, Command, Flags } from '@oclif/core';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { resolveClusterRef } from '../../../lib/resolve-cluster';
import {
  SshAccessChange,
  printSshChange,
  sshAccessApi,
  sshAccessPath,
} from '../../../lib/ssh-access-view';

const DEFAULT_KEYS = ['id_ed25519.pub', 'id_ecdsa.pub', 'id_rsa.pub'];

export default class ClusterSshAccessAddKey extends Command {
  static readonly summary = 'Add your public key to every server of a cluster';

  static readonly description =
    'Adds one public key, the line of a .pub file, for the login account of every server. ' +
    'With it you log in directly, with or without Flui, alongside `flui ssh`. ' +
    'Without --key-file, the first of ~/.ssh/id_ed25519.pub, id_ecdsa.pub and id_rsa.pub is used.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> my-cluster',
    '<%= config.bin %> <%= command.id %> my-cluster --key-file ~/.ssh/work.pub',
  ];

  static readonly args = {
    cluster: Args.string({ description: 'Cluster name or ID', required: true }),
  };

  static readonly flags = {
    'key-file': Flags.string({
      description: 'The public key file (ends in .pub)',
    }),
    json: Flags.boolean({ description: 'Print the result as JSON' }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(ClusterSshAccessAddKey);
    const file = this.keyFile(flags['key-file']);
    const publicKey = readFileSync(file, 'utf8').trim();
    if (/PRIVATE KEY/.test(publicKey)) {
      this.error(
        `${file} is a private key, which never leaves your computer. Pass the .pub file next to it.`,
      );
    }
    const { id, name } = await resolveClusterRef(args.cluster);
    const change = await sshAccessApi()
      .post<SshAccessChange>(sshAccessPath(id, '/keys'), { publicKey })
      .catch((error: Error) => this.error(error.message));
    if (flags.json) {
      this.log(JSON.stringify(change, null, 2));
      return;
    }
    this.log(`\n  ${name}: key ${change.fingerprint ?? ''} from ${file}`);
    const ok = printSshChange((line) => this.log(line), change, 'key added');
    if (!ok) this.exit(1);
  }

  private keyFile(given?: string): string {
    if (given) {
      const path = given.replace(/^~(?=\/)/, homedir());
      if (!existsSync(path)) this.error(`No file at ${given}.`);
      return path;
    }
    const found = DEFAULT_KEYS.map((f) => join(homedir(), '.ssh', f)).find(
      (path) => existsSync(path),
    );
    if (!found) {
      this.error(
        'No public key in ~/.ssh. Create one with `ssh-keygen -t ed25519`, or pass --key-file.',
      );
    }
    return found;
  }
}
