import { Args, Command } from '@oclif/core';
import chalk from 'chalk';
import { IdentityClient } from '../../../lib/identity-client';
import { invitationMailLine } from '../../../lib/mail-identity';

export default class IdentityUsersResendInvite extends Command {
  static readonly description =
    'Send a pending invitation again, for someone invited before the install’s mail worked';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %> <install-id> <user-id>',
  ];
  static readonly args = {
    install: Args.string({
      description: 'Identity install id',
      required: true,
    }),
    user: Args.string({
      description: 'User id, as `flui identity users` lists it',
      required: true,
    }),
  };

  async run(): Promise<void> {
    const { args } = await this.parse(IdentityUsersResendInvite);
    const result = await IdentityClient.fromConfig().resendInvite(
      args.install,
      args.user,
    );
    const line = invitationMailLine(result);
    if (result.mail === 'will_send') {
      this.log(`${chalk.green('✔')} Invitation sent again to ${args.user}`);
      this.log(`  ${chalk.dim(line)}`);
      return;
    }
    this.log(`${chalk.yellow('!')} ${line}`);
  }
}
