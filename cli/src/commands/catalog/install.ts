import { Args, Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import {
  CatalogClient,
  CatalogInstall,
  InstallCatalogAppInput,
} from '../../lib/catalog-client';
import { ProjectClient } from '../../lib/project-client';
import { resolveClusterRef } from '../../lib/resolve-cluster';
import { printContextBanner } from '../../lib/context-banner';
import {
  udpPortLine,
  udpPortsHint,
  type UdpPortsView,
} from '../../lib/udp-ports';
import { promptInput, promptMaskedInput } from '../../lib/prompts';
import {
  parseDependencyChoices,
  parseInstallOptions,
} from '../../lib/install-options';
import {
  isCapacityRefusal,
  parseResourceOverrides,
  withCapacityFlagsHint,
} from '../../lib/resource-overrides';

function colorStatus(status: string): string {
  switch (status) {
    case 'RUNNING':
      return chalk.green(status);
    case 'FAILED':
      return chalk.red(status);
    case 'PENDING':
    case 'INSTALLING':
      return chalk.cyan(status);
    default:
      return status;
  }
}

function parsePairs(pairs: string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of pairs ?? []) {
    const eq = p.indexOf('=');
    if (eq < 1) {
      throw new Error(`Expected KEY=value, got "${p}"`);
    }
    out[p.slice(0, eq)] = p.slice(eq + 1);
  }
  return out;
}

export default class CatalogInstallCmd extends Command {
  static readonly id = 'catalog:install';
  static readonly description = 'Install a catalog application on a cluster';
  static readonly examples = [
    '<%= config.bin %> <%= command.id %> umami',
    '<%= config.bin %> <%= command.id %> umami --name "Umami" --wait',
    '<%= config.bin %> <%= command.id %> gitea --input GITEA_ADMIN_EMAIL=me@example.com --wait',
    '<%= config.bin %> <%= command.id %> postgresql --option pooler=false',
    '<%= config.bin %> <%= command.id %> postgresql --option poolerSessionMode=true',
    '<%= config.bin %> <%= command.id %> debezium --dependency kafka=new',
    '<%= config.bin %> <%= command.id %> postgresql --memory-limit 1Gi --memory-request 256Mi',
  ];
  static readonly args = {
    slug: Args.string({
      description: 'Catalog slug, as listed by `flui catalog list`',
      required: true,
    }),
  };
  static readonly flags = {
    cluster: Flags.string({ description: 'Cluster name or id' }),
    project: Flags.string({
      description:
        'Project the installed applications go to (slug, name or id, see flui project list). Default: your personal project.',
    }),
    name: Flags.string({ description: 'Display name (defaults to the slug)' }),
    domain: Flags.string({
      description:
        'Custom FQDN. Omitted, the cluster zone assigns <install>.<zone>',
    }),
    input: Flags.string({
      multiple: true,
      description: 'Answer to a manifest prompt, as KEY=value (repeatable)',
    }),
    env: Flags.string({
      multiple: true,
      description: 'Override a userEditable env entry, as KEY=value',
    }),
    option: Flags.string({
      multiple: true,
      description:
        'Turn a feature the app declares on or off, as key=true|false (repeatable). PostgreSQL: pooler (default true), poolerSessionMode (default false)',
    }),
    dependency: Flags.string({
      multiple: true,
      description:
        'For a block that needs another one, as alias=new (install a dedicated one) or alias=<application id> (reuse one already running). Debezium: kafka',
    }),
    'memory-limit': Flags.string({
      description:
        'Most memory the app may use, e.g. 1Gi. The capacity check counts this. Omitted: the size the app declares',
    }),
    'memory-request': Flags.string({
      description:
        'Memory set aside for the app, e.g. 256Mi. Omitted: the size the app declares',
    }),
    'cpu-limit': Flags.string({
      description:
        'Most CPU the app may use, e.g. 1 or 500m. Omitted: the size the app declares',
    }),
    'cpu-request': Flags.string({
      description:
        'CPU set aside for the app, e.g. 100m. The capacity check counts this. Omitted: the size the app declares',
    }),
    'skip-endpoint': Flags.boolean({
      default: false,
      description: 'Install without DNS and TLS; configure them later',
    }),
    auth: Flags.string({
      options: ['native', 'oidc', 'proxy', 'none'],
      description:
        'How people sign in, among the modes the app offers (default: the app’s own default)',
    }),
    identity: Flags.string({
      description:
        'With --auth oidc: the identity install (`flui identity installs`) the app signs its users in with. Omitted: Flui sign-in, for your team',
    }),
    'allow-master-placement': Flags.boolean({
      default: false,
      description:
        'Let dedicated-storage components run on the control-plane node, for a cluster with no worker',
    }),
    force: Flags.boolean({
      default: false,
      description:
        'Install even when the capacity check refuses it. The check counts memory limits, not what the app sets aside, so the app may be stopped for memory if it reaches its limit',
    }),
    wait: Flags.boolean({
      default: false,
      description: 'Poll until the install leaves PENDING/INSTALLING',
    }),
    timeout: Flags.integer({
      default: 900,
      description: 'Seconds to wait with --wait',
    }),
    json: Flags.boolean({ default: false }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(CatalogInstallCmd);
    printContextBanner();

    const cluster = await resolveClusterRef(flags.cluster);
    const catalog = CatalogClient.fromConfig();

    const options = parseInstallOptions(flags.option);
    const resourceOverrides = parseResourceOverrides(flags);
    if (
      resourceOverrides &&
      !(await catalog.resourceOverridesSupported(args.slug))
    ) {
      this.error(
        `${args.slug} installs several parts at the sizes it declares, so the memory and CPU flags do not apply to it.`,
      );
    }
    const userInputs = parsePairs(flags.input) ?? {};
    if (process.stdin.isTTY && !flags.json) {
      await this.askMissingInputs(catalog, args.slug, userInputs);
    }

    const projectId = flags.project
      ? await ProjectClient.fromConfig().resolveId(flags.project)
      : undefined;
    let install = await catalog
      .install(args.slug, {
        clusterId: cluster.id,
        projectId,
        displayName: flags.name ?? args.slug,
        domain: flags.domain,
        skipEndpoint: flags['skip-endpoint'],
        authMode: flags.auth as InstallCatalogAppInput['authMode'],
        identityInstallId: flags.identity,
        dependencyChoices: parseDependencyChoices(flags.dependency),
        allowMasterPlacement: flags['allow-master-placement'],
        force: flags.force,
        userInputs: Object.keys(userInputs).length ? userInputs : undefined,
        envOverrides: parsePairs(flags.env),
        options,
        resourceOverrides,
      })
      .catch(async (err: unknown) => {
        throw await this.withCapacityHint(catalog, args.slug, err);
      });

    if (flags.wait) {
      install = await this.pollUntilSettled(catalog, install, flags.timeout);
    }
    const udpPorts = await catalog
      .udpPorts(args.slug, cluster.id)
      .then((view) => ({
        ...view,
        ports: view.ports.map(({ takenBy: _ownPort, ...p }) => p),
      }))
      .catch(() => null);

    if (flags.json) {
      this.log(JSON.stringify({ cluster, install, udpPorts }, null, 2));
      return;
    }

    this.log('');
    this.log(`   ${chalk.bold(install.displayName)}  ${chalk.dim(install.id)}`);
    this.log(`   state    ${colorStatus(install.status)}`);
    if (install.resolvedFqdn) {
      this.log(`   url      https://${install.resolvedFqdn}`);
    }
    if (install.errorMessage) {
      this.log(`   ${chalk.red('why')}      ${install.errorMessage}`);
    }
    if (install.canResume) {
      this.log(`   finish   flui app finish ${install.slug}`);
    }
    this.printUdpPorts(udpPorts);
    this.log(
      flags.wait
        ? ''
        : chalk.dim(`\n   Follow it with: flui catalog status ${install.id}\n`),
    );

    if (install.status === 'FAILED') this.exit(1);
  }

  private async withCapacityHint(
    catalog: CatalogClient,
    slug: string,
    err: unknown,
  ): Promise<unknown> {
    if (!(err instanceof Error) || !isCapacityRefusal(err.message)) return err;
    const resizable = await catalog
      .resourceOverridesSupported(slug)
      .catch(() => false);
    err.message = withCapacityFlagsHint(err.message, resizable);
    return err;
  }

  /**
   * The inputs the app needs and the command did not carry, asked for here,
   * so the person learns which ones they are before the install is refused.
   */
  private printUdpPorts(view: UdpPortsView | null): void {
    for (const p of view?.ports ?? []) {
      const line = udpPortLine(p);
      this.log(`   udp      ${p.state === 'open' ? line : chalk.yellow(line)}`);
    }
    const hint = view?.ports.length ? udpPortsHint(view) : null;
    if (hint) this.log(chalk.dim(`   ${hint}`));
  }

  private async askMissingInputs(
    catalog: CatalogClient,
    slug: string,
    userInputs: Record<string, string>,
  ): Promise<void> {
    const prompts = await catalog.getPrompts(slug).catch(() => []);
    for (const p of prompts) {
      if (userInputs[p.name] !== undefined || p.default !== undefined) continue;
      const label = p.label ?? p.name;
      if (p.description) this.log(chalk.dim(`   ${p.description}`));
      const validate = (value: string): string | undefined => {
        if (p.minLength !== undefined && value.length < p.minLength)
          return `At least ${p.minLength} characters.`;
        if (p.maxLength !== undefined && value.length > p.maxLength)
          return `At most ${p.maxLength} characters.`;
        if (p.pattern && !new RegExp(p.pattern).test(value))
          return p.patternDescription ?? `Must match ${p.pattern}.`;
        return undefined;
      };
      if (p.sensitive) {
        for (;;) {
          const value = await promptMaskedInput(label);
          const problem = validate(value);
          if (!problem) {
            userInputs[p.name] = value;
            break;
          }
          this.log(chalk.red(`  ${problem}`));
        }
      } else {
        userInputs[p.name] = await promptInput({ message: label, validate });
      }
    }
  }

  private async pollUntilSettled(
    catalog: CatalogClient,
    initial: CatalogInstall,
    timeoutSeconds: number,
  ): Promise<CatalogInstall> {
    const deadline = Date.now() + timeoutSeconds * 1000;
    let current = initial;
    let lastStatus = '';
    while (
      (current.status === 'PENDING' || current.status === 'INSTALLING') &&
      Date.now() < deadline
    ) {
      if (current.status !== lastStatus) {
        lastStatus = current.status;
        this.log(chalk.dim(`   ${colorStatus(current.status)}…`));
      }
      await new Promise((r) => setTimeout(r, 5000));
      current = await catalog.getInstall(current.id);
    }
    if (current.status === 'PENDING' || current.status === 'INSTALLING') {
      this.log(
        chalk.yellow(
          `\n   Still installing after ${timeoutSeconds}s — it keeps going without this command.`,
        ),
      );
    }
    return current;
  }
}
