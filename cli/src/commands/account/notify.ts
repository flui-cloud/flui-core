import { Command, Flags } from '@oclif/core';
import {
  AccountClient,
  NOTIFY_LEVELS,
  NotificationChoice,
  NotifyLevel,
} from '../../lib/account-client';
import { choiceTable } from '../../lib/account-view';
import { ProjectClient } from '../../lib/project-client';
import { resolveAppOnAnyCluster } from '../../lib/resolve-app';

export default class AccountNotify extends Command {
  static readonly description =
    'Choose what your devices tell you about one application or project. Without a level it lists what you chose. The Inbox keeps everything.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %>',
    '<%= config.bin %> <%= command.id %> --project lab --level nothing',
    '<%= config.bin %> <%= command.id %> --app shop --level all',
    '<%= config.bin %> <%= command.id %> --app shop --level default',
  ];

  static readonly enableJsonFlag = true;

  static readonly flags = {
    app: Flags.string({
      description: 'Application, by name or id',
      exclusive: ['project'],
      dependsOn: ['level'],
    }),
    project: Flags.string({
      description: 'Project, by name, slug or id',
      exclusive: ['app'],
      dependsOn: ['level'],
    }),
    level: Flags.option({
      options: [...NOTIFY_LEVELS, 'default'] as const,
      description:
        'all: finished work too. important: what waits for you or went wrong. nothing: only the Inbox. default: what each device does',
    })(),
  };

  async run(): Promise<NotificationChoice[]> {
    const { flags } = await this.parse(AccountNotify);
    try {
      const account = AccountClient.fromConfig();
      if (flags.level) {
        await this.choose(account, flags.level, flags.app, flags.project);
      }
      const choices = await account.notificationChoices();
      if (!this.jsonEnabled()) {
        this.log(
          choices.length
            ? choiceTable(choices)
            : 'Nothing chosen: each device tells you what it is set to.',
        );
      }
      return choices;
    } catch (e) {
      this.error(e instanceof Error ? e.message : String(e), { exit: 1 });
    }
  }

  private async choose(
    account: AccountClient,
    level: NotifyLevel | 'default',
    app?: string,
    project?: string,
  ): Promise<void> {
    if (!app && !project) {
      throw new Error('Say what it is about: --app or --project.');
    }
    const about = app ? 'application' : 'project';
    const id = app
      ? (await resolveAppOnAnyCluster(app)).id
      : await ProjectClient.fromConfig().resolveId(project as string);
    await account.chooseNotifications(about, id, level);
  }
}
