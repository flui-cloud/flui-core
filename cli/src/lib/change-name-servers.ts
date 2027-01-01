import { confirm } from '@inquirer/prompts';
import chalk from 'chalk';
import ora from 'ora';
import {
  NameServersChoice,
  SLOW_FOR_NEW_NAMES,
  describeNameServers,
  slowForNewNames,
  wrongChoice,
} from 'src/modules/infrastructure/clusters/utils/name-servers.core';
import type { NameServersView } from 'src/modules/name-servers/name-servers-view.core';
import { followOperation } from './follow-operation';
import { NameServersClient } from './name-servers-client';

/** The list with one more, or why it cannot be. */
export function withOneMore(
  view: NameServersView,
  address: string,
): { choice: NameServersChoice } | { wrong: string } {
  if (view.choice?.source !== 'addresses') {
    return {
      wrong: view.choice
        ? "This cluster uses the provider's own name servers, so there is no list to add to. Choose the whole list with `flui dns resolvers set`."
        : 'The servers have not reported their name servers yet. Choose the whole list with `flui dns resolvers set`.',
    };
  }
  return checked({
    source: 'addresses',
    servers: [...view.choice.servers, address],
  });
}

/** The list without one, or why it cannot be. */
export function withoutOne(
  view: NameServersView,
  address: string,
): { choice: NameServersChoice } | { wrong: string } {
  if (view.choice?.source !== 'addresses') {
    return {
      wrong:
        'There is no list of name servers to remove one from. Choose one with `flui dns resolvers set`.',
    };
  }
  if (!view.choice.servers.includes(address)) {
    return {
      wrong: `${address} is not one of them: ${describeNameServers(view.choice)}.`,
    };
  }
  if (view.choice.servers.length === 1) {
    return {
      wrong: `${address} is the only one. Add another before removing it.`,
    };
  }
  return checked({
    source: 'addresses',
    servers: view.choice.servers.filter((one) => one !== address),
  });
}

function checked(
  choice: NameServersChoice,
): { choice: NameServersChoice } | { wrong: string } {
  const wrong = wrongChoice(choice);
  return wrong ? { wrong } : { choice };
}

/** Asks, starts the change and follows it. True when the cluster uses the new ones. */
export async function changeNameServers(
  client: NameServersClient,
  cluster: { id: string; name: string },
  now: NameServersView,
  choice: NameServersChoice,
  opts: { yes: boolean; log: (line: string) => void },
): Promise<boolean> {
  opts.log('');
  opts.log(`   ${chalk.bold('Now:')}   ${now.says}`);
  opts.log(`   ${chalk.bold('After:')} ${describeNameServers(choice)}`);
  if (slowForNewNames(choice)) {
    opts.log(chalk.yellow(`   ! ${SLOW_FOR_NEW_NAMES}`));
  }
  opts.log(
    chalk.dim(
      '   They are tried from every server first, then the servers change one at a time. Nothing restarts, and they go back by themselves if names stop being found.',
    ),
  );
  opts.log('');
  if (
    !opts.yes &&
    !(await confirm({
      message: `Change the name servers of ${cluster.name}?`,
      default: false,
    }))
  ) {
    return false;
  }
  const started = await client.change(cluster.id, choice);
  const operationId = started.change?.operationId;
  if (!operationId) return true;
  const spinner = ora(started.change?.says ?? 'Changing').start();
  const ended = await followOperation<{ message?: string }>(
    client.api,
    operationId,
    {
      intervalMs: 3000,
      onUpdate: (op) => {
        if (op.metadata?.message) spinner.text = op.metadata.message;
      },
    },
  );
  const said = ended?.errorMessage ?? ended?.metadata?.message;
  if (ended?.status === 'COMPLETED') {
    spinner.succeed(said ?? 'Done');
    return true;
  }
  spinner.fail(said ?? 'It did not finish');
  return false;
}
