import { confirm, input } from '@inquirer/prompts';
import chalk from 'chalk';
import { detectAgents } from './agent-files';
import { inspectAgentHygiene } from './agent-hygiene';
import { DeployLinkIo, DeployLinkResult, deployLinkLines } from './deploy-link';
import { connectInstallation, readProfileKey } from './installation';
import { ENV_NAME, localProfiles } from './link-file';
import { applyLink, fetchSkill, reachAll, writeLinkFile } from './link-setup';
import { printHygiene, printOutcomes } from './print-outcomes';

export function runsInCi(env: NodeJS.ProcessEnv = process.env): boolean {
  const ci = (env.CI ?? '').trim().toLowerCase();
  return !!ci && ci !== 'false' && ci !== '0';
}

export function localDeployLinkIo(interactive: boolean): DeployLinkIo {
  return {
    interactive,
    askName: (suggested, taken) =>
      input({
        message: 'Name this environment in the repository link',
        default: suggested ?? undefined,
        validate: (value) => {
          const name = value.trim();
          if (!ENV_NAME.test(name)) return 'letters, digits, "-" and "_"';
          if (taken.includes(name)) return `${name} is already linked`;
          return true;
        },
      }),
    askAgents: () =>
      confirm({
        message:
          'Prepare this repository for coding agents? Adds a Flui block to AGENTS.md, the Flui skill and the MCP entries of the agents found here',
        default: true,
      }),
    writeLink: writeLinkFile,
    async prepareAgents(root, link, local) {
      const source = {
        ...link,
        environments: { [link.default]: link.environments[link.default] },
      };
      const reach = await reachAll(source, {
        profiles: localProfiles,
        readKey: readProfileKey,
        connect: connectInstallation,
      });
      const skill = await fetchSkill(source, reach);
      const outcomes = applyLink(root, link, {
        local,
        agents: detectAgents(root),
        skill: skill.ok ? skill.content : null,
      });
      return {
        outcomes,
        ...(skill.ok === false ? { problem: skill.problem } : {}),
      };
    },
  };
}

export function printDeployLink(result: DeployLinkResult): void {
  const [head, ...rest] = deployLinkLines(result);
  if (!head) return;
  console.log(
    result.status === 'linked'
      ? chalk.cyan(`  ${head}`)
      : chalk.dim(`  ${head}`),
  );
  for (const line of rest) console.log(chalk.dim(`  ${line}`));
  if (result.status !== 'linked') {
    console.log('');
    return;
  }
  if (result.agents === 'prepared' || result.agents === 'refreshed') {
    printOutcomes(
      result.root,
      result.outcomes.filter((o) => o.action !== 'unchanged'),
    );
  }
  if (result.agents === 'prepared') {
    printHygiene(inspectAgentHygiene(result.root));
  } else {
    console.log('');
  }
}
