import { Command, Flags } from '@oclif/core';
import { confirm, input } from '@inquirer/prompts';
import chalk from 'chalk';
import { basename } from 'node:path';
import { ConfigStorage } from '../lib/config-storage';
import {
  AGENT_IDS,
  detectAgents,
  parseAgents,
} from '../lib/repo-link/agent-files';
import { displayPath } from '../lib/repo-link/repo-files';
import { inspectAgentHygiene } from '../lib/repo-link/agent-hygiene';
import { printHygiene, printOutcomes } from '../lib/repo-link/print-outcomes';
import {
  connectInstallation,
  readProfileKey,
} from '../lib/repo-link/installation';
import { CheckDeps, CheckStep, checkLink } from '../lib/repo-link/link-check';
import {
  FoundLink,
  RepoLink,
  findLink,
  localProfiles,
  normaliseInstallation,
  repoRoot,
} from '../lib/repo-link/link-file';
import {
  EnvFlag,
  Reach,
  applyLink,
  buildLink,
  fetchSkill,
  parseEnvFlag,
  parseProfileFlag,
  reachAll,
  recordClusters,
} from '../lib/repo-link/link-setup';

export default class Link extends Command {
  static readonly description =
    'Tell coding agents working in this repository that its application runs on Flui: which installation each environment uses, which application, and how to reach it. Writes .flui/link.local.json, kept out of git (or .flui/link.json with --share), a Flui block in AGENTS.md, the Flui skill, and an MCP entry that starts `flui mcp`, then reports instructions elsewhere on this machine that could lead agents away from Flui. `flui deploy` records the link by itself. No key is ever written: keys stay in your CLI profiles.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> --env production=https://api.flui.example.eu:shop',
    '<%= config.bin %> <%= command.id %> --env production=https://api.flui.example.eu:shop --env staging=https://api.staging.example.eu:shop',
    '<%= config.bin %> <%= command.id %> --profile staging=staging-agent',
    '<%= config.bin %> <%= command.id %> --agents codex,cursor',
    '<%= config.bin %> <%= command.id %> --share',
    '<%= config.bin %> <%= command.id %> --check',
  ];

  static readonly flags = {
    env: Flags.string({
      multiple: true,
      description:
        'An environment as name=url[:app], e.g. production=https://api.flui.example.eu:shop. Repeat for each; merged into an existing link',
    }),
    profile: Flags.string({
      multiple: true,
      description:
        'Pin the CLI profile an environment uses, as environment=profile (default: the profile whose API address is the installation)',
    }),
    default: Flags.string({
      description:
        'The environment used when none is named (default: the first --env, or the current default)',
    }),
    share: Flags.boolean({
      description:
        'Commit the link for the whole team: write .flui/link.json, with the installation addresses, instead of .flui/link.local.json, which stays on this machine',
      default: false,
    }),
    agents: Flags.string({
      description: `Agents to configure besides .mcp.json: a comma-separated list of ${AGENT_IDS.join(', ')}, or all (default: the agents whose folders already exist)`,
    }),
    check: Flags.boolean({
      description:
        'Check each linked environment: link valid, profile found, key accepted, application exists — and print the command that fixes each gap',
      default: false,
    }),
  };

  private deps(): CheckDeps {
    return {
      profiles: localProfiles,
      readKey: readProfileKey,
      connect: connectInstallation,
    };
  }

  async run(): Promise<void> {
    const { flags } = await this.parse(Link);
    let found: FoundLink | null;
    try {
      found = findLink(process.cwd());
    } catch (error) {
      if (flags.check) {
        console.log(chalk.red(`\n  ✗ ${(error as Error).message}`));
        console.log(
          chalk.dim(
            '    fix: correct the file, or write it again with flui link --env name=url:app\n',
          ),
        );
        this.exit(1);
      }
      this.error((error as Error).message);
    }

    if (flags.check) {
      await this.check(found);
      return;
    }

    try {
      await this.link(found, flags);
    } catch (error) {
      this.error((error as Error).message);
    }
  }

  private async check(found: FoundLink | null): Promise<void> {
    if (!found) {
      console.log(
        chalk.red(
          '\n  ✗ This repository is not linked to Flui: no .flui/link.local.json or .flui/link.json from here upward.',
        ),
      );
      console.log(
        chalk.dim(
          '    fix: flui link --env production=https://<installation>:<app>\n',
        ),
      );
      this.exit(1);
    }
    console.log(chalk.dim(`\n  ${displayPath(process.cwd(), found.file)}\n`));
    const checks = await checkLink(found.link, this.deps());
    for (const c of checks) {
      const label = c.isDefault ? `${c.environment} (default)` : c.environment;
      const mark = c.ok ? chalk.green('✓') : chalk.red('✗');
      console.log(
        `  ${mark} ${chalk.bold(label)}  ${c.installation} · app ${c.app}`,
      );
      for (const step of c.steps) this.printStep(step);
      console.log('');
    }
    printHygiene(inspectAgentHygiene(found.root), { reportClean: true });
    if (checks.some((c) => !c.ok)) this.exit(1);
  }

  private printStep(step: CheckStep): void {
    const mark = step.ok ? chalk.green('✓') : chalk.red('✗');
    const detail = step.detail ? chalk.dim(`  ${step.detail}`) : '';
    console.log(`      ${mark} ${step.label}${detail}`);
    if (step.fix) console.log(`        ${chalk.yellow('fix:')} ${step.fix}`);
  }

  private async link(
    found: FoundLink | null,
    flags: {
      env?: string[];
      profile?: string[];
      default?: string;
      share: boolean;
      agents?: string;
    },
  ): Promise<void> {
    const root = found?.root ?? repoRoot(process.cwd());
    const local = flags.share ? false : (found?.local ?? true);
    let envs: EnvFlag[] = (flags.env ?? []).map(parseEnvFlag);
    const pins = (flags.profile ?? []).map(parseProfileFlag);

    if (!envs.length && !found) {
      if (!process.stdin.isTTY || !process.stdout.isTTY) {
        throw new Error(
          'Name the environments to link: flui link --env production=https://<installation>:<app> [--env staging=…]',
        );
      }
      envs = await this.ask(root);
    }

    const link: RepoLink = {
      ...buildLink(found?.link ?? null, envs, pins, flags.default),
      agents: true,
    };
    const agents = flags.agents
      ? parseAgents(flags.agents)
      : detectAgents(root);

    const reach = await reachAll(link, this.deps());
    const notes = await recordClusters(link, reach);
    const skill = await fetchSkill(link, reach);

    const outcomes = applyLink(root, link, {
      local,
      agents,
      skill: skill.ok ? skill.content : null,
    });
    console.log(chalk.cyan(`\n  Linked ${basename(root)} to Flui\n`));
    printOutcomes(root, outcomes);
    if (skill.ok === false) {
      console.log(
        chalk.yellow(`\n  The Flui skill was not written: ${skill.problem}`),
      );
      if (skill.fix)
        console.log(
          `  ${chalk.yellow('fix:')} ${skill.fix}, then run flui link again`,
        );
    }

    this.printEnvironments(link, reach);
    for (const note of notes) console.log(chalk.yellow(`  ! ${note}`));
    printHygiene(inspectAgentHygiene(root));
    console.log(
      chalk.dim(
        '\n  Agents start the Flui MCP server themselves with `flui mcp`. Check the link any time with `flui link --check`.\n',
      ),
    );
  }

  private printEnvironments(link: RepoLink, reach: Map<string, Reach>): void {
    console.log(chalk.cyan('\n  Environments\n'));
    for (const [name, entry] of Object.entries(link.environments)) {
      const r = reach.get(name);
      const label = name === link.default ? `${name} (default)` : name;
      const mark = r?.reached ? chalk.green('✓') : chalk.yellow('!');
      const who = r?.reached
        ? chalk.dim(` · profile ${r.reached.profile}`)
        : '';
      console.log(
        `  ${mark} ${chalk.bold(label)}  ${normaliseInstallation(entry.installation)} · app ${entry.app}${who}`,
      );
      const gap = r?.steps.find((s) => !s.ok);
      if (gap) {
        console.log(chalk.dim(`      ${gap.detail ?? gap.label}`));
        if (gap.fix) console.log(`      ${chalk.yellow('fix:')} ${gap.fix}`);
      }
    }
  }

  private async ask(root: string): Promise<EnvFlag[]> {
    const active = new ConfigStorage().getApiUrl();
    const envs: EnvFlag[] = [];
    let more = true;
    while (more) {
      const first = !envs.length;
      const name = await input({
        message: 'Environment name',
        default: first ? 'production' : 'staging',
        validate: (v) =>
          /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(v.trim()) ||
          'letters, digits, "-" and "_"',
      });
      const url = await input({
        message: `Flui API address of the ${name.trim()} installation`,
        default: first && active ? normaliseInstallation(active) : undefined,
        validate: (v) => {
          try {
            normaliseInstallation(v);
            return true;
          } catch (error) {
            return (error as Error).message;
          }
        },
      });
      const app = await input({
        message: `Application name on ${name.trim()}`,
        default: envs[0]?.app ?? basename(root),
        validate: (v) => !!v.trim() || 'an application name is needed',
      });
      envs.push({
        name: name.trim(),
        installation: normaliseInstallation(url),
        app: app.trim(),
      });
      more = await confirm({
        message: 'Add another environment?',
        default: false,
      });
    }
    return envs;
  }
}
