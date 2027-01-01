import { Command, Flags } from '@oclif/core';
import type { NameServersChoice } from 'src/modules/infrastructure/clusters/utils/name-servers.core';
import type { NameServersView } from 'src/modules/name-servers/name-servers-view.core';
import { changeNameServers } from './change-name-servers';
import { printContextBanner } from './context-banner';
import { NameServersClient } from './name-servers-client';
import { nameServerLines } from './name-servers-render';
import { resolveClusterRef } from './resolve-cluster';

export const changeFlags = {
  cluster: Flags.string({ description: 'Cluster name or id' }),
  yes: Flags.boolean({
    char: 'y',
    default: false,
    description: 'Do not ask before changing',
  }),
};

/** What `add`, `remove` and `set` share: read, decide the new list, ask, follow. */
export abstract class NameServersCommand extends Command {
  protected async changeTo(
    flags: { cluster?: string; yes: boolean },
    decide: (
      view: NameServersView,
    ) => { choice: NameServersChoice } | { wrong: string },
  ): Promise<void> {
    printContextBanner();
    const cluster = await resolveClusterRef(flags.cluster);
    const client = NameServersClient.fromConfig();
    const now = await client.view(cluster.id);
    if (now.whyNot) this.error(now.whyNot, { exit: 1 });
    const decided = decide(now);
    if ('wrong' in decided) this.error(decided.wrong, { exit: 1 });
    const asked = decided.choice;
    const changed = await changeNameServers(client, cluster, now, asked, {
      yes: flags.yes,
      log: (line) => this.log(line),
    }).catch((error) => {
      if (error?.name === 'ExitPromptError') return null;
      const said = error?.response?.data?.message ?? error?.message;
      this.error(Array.isArray(said) ? said.join('. ') : said, { exit: 1 });
    });
    if (changed === null) return;
    const after = await client.view(cluster.id);
    this.log('');
    for (const line of nameServerLines(after, cluster.name)) this.log(line);
    this.log('');
    if (!changed && after.change?.status === 'FAILED') this.exit(1);
  }
}
