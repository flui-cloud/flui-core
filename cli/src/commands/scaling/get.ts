import { Args, Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import type {
  ScalingGroupResponseDto,
  StandingOrderResponseDto,
} from 'src/modules/infrastructure/scaling/dto/scaling-response.dto';
import {
  ScalingClient,
  resolveGroup,
  scalingErrorLines,
} from '../../lib/scaling-client';
import { dumpScalingGroupDocument } from '../../lib/scaling-file';
import {
  NO_PRICE,
  boundRows,
  costLines,
  describeActuation,
  describeCapability,
  describeDrain,
  describeMemoryTrigger,
  describeSettle,
  describeStandingOrder,
  describeStrategy,
  formatEurPerMonth,
  toScalingGroupDocument,
} from '../../lib/scaling-view';

export default class ScalingGet extends Command {
  static readonly description =
    'Show a scaling group: its limits in nodes, what they cost with the provider prices (from the minimum to the maximum), where and what it may add, and the spending ceiling underneath.';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %>',
    '<%= config.bin %> <%= command.id %> general --cluster prod-eu',
    '<%= config.bin %> <%= command.id %> --output yaml',
  ];

  static readonly args = {
    group: Args.string({
      description:
        'Scaling group name or ID (default: the only group of the cluster)',
      required: false,
    }),
  };

  static readonly flags = {
    cluster: Flags.string({
      char: 'c',
      description: 'Cluster name or ID (default: auto-detect)',
    }),
    output: Flags.string({
      char: 'o',
      description: 'Output format',
      options: ['table', 'json', 'yaml'],
      default: 'table',
    }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(ScalingGet);

    try {
      const client = ScalingClient.open();
      const { group } = await resolveGroup(client, flags.cluster, args.group);

      if (flags.output === 'json') {
        console.log(JSON.stringify(group, null, 2));
        return;
      }
      if (flags.output === 'yaml') {
        process.stdout.write(
          dumpScalingGroupDocument(toScalingGroupDocument(group)),
        );
        return;
      }
      this.print(group);
    } catch (error: unknown) {
      console.log('');
      for (const line of scalingErrorLines(error)) {
        console.log(chalk.red(`  ${line}`));
      }
      console.log('');
      this.exit(1);
    }
  }

  private print(group: ScalingGroupResponseDto): void {
    console.log('');
    console.log(
      `  ${chalk.cyan(chalk.bold(group.name))}  ${chalk.dim(`on ${group.clusterName} · ${group.provider}`)}`,
    );
    console.log(`  ${chalk.dim(describeCapability(group.capability))}`);
    console.log('');

    for (const row of boundRows(group.bounds, group.provision)) {
      console.log(
        `  ${row.role.padEnd(9)}${chalk.dim(row.field.padEnd(10))}${chalk.bold(
          String(row.value).padEnd(4),
        )}${chalk.dim(row.meaning)}`,
      );
    }
    console.log('');
    this.printCost(group);

    console.log(
      `  ${'regions'.padEnd(11)}${group.regions.length ? group.regions.join(', ') : chalk.dim('none named')}`,
    );
    console.log(
      `  ${'shapes'.padEnd(11)}${
        group.shapes.length
          ? group.shapes.join(chalk.dim(' → ')) +
            chalk.dim('   (in order of preference)')
          : chalk.dim('none named')
      }`,
    );
    console.log(
      `  ${'strategy'.padEnd(11)}${group.strategy}  ${chalk.dim(describeStrategy(group.strategy))}`,
    );
    console.log(
      `  ${'settle'.padEnd(11)}${chalk.dim(describeSettle(group.settleSeconds))}`,
    );
    console.log(
      `  ${'memory'.padEnd(11)}${chalk.dim(describeMemoryTrigger(group.memoryTriggerPercent ?? null))}`,
    );
    console.log(`  ${'limits'.padEnd(11)}${this.limitsLine(group)}`);
    console.log(`  ${'provision'.padEnd(11)}${group.provision}`);
    this.printActuation(group);
    this.printPurchase(group);
    if (
      group.purchaseHeld?.until &&
      group.purchaseHeld.cause === 'did-not-join'
    ) {
      console.log(
        `  ${'paused'.padEnd(11)}${chalk.yellow('node given back')} — the machine ordered at ${new Date(group.purchaseHeld.failedAt).toLocaleTimeString()} never joined the cluster; another one is tried from ${new Date(group.purchaseHeld.until).toLocaleTimeString()}`,
      );
    } else if (group.purchaseHeld?.until) {
      console.log(
        `  ${'paused'.padEnd(11)}${chalk.yellow('sold out')} — the machine ordered at ${new Date(group.purchaseHeld.failedAt).toLocaleTimeString()} was not available and nothing was created; availability decides again at ${new Date(group.purchaseHeld.until).toLocaleTimeString()}`,
      );
    } else if (group.purchaseHeld) {
      const cause = group.purchaseHeld.error
        ? ': ' + group.purchaseHeld.error
        : '';
      console.log(
        `  ${'held'.padEnd(11)}${chalk.yellow('adds nothing more')} — the node it tried to add at ${new Date(group.purchaseHeld.failedAt).toLocaleString()} failed${cause}`,
      );
      console.log(
        chalk.dim(
          `  ${''.padEnd(11)}Once the cause is fixed: flui scaling retry ${group.name}`,
        ),
      );
    }

    if (group.requirement) {
      console.log(
        `  ${'requirement'.padEnd(11)}${group.requirement.cpu} cpu · ${group.requirement.memory}  ` +
          chalk.dim(
            '(what a machine has to hold, since no catalogue names shapes here)',
          ),
      );
    }

    this.printOrders(group.standingOrders ?? []);
    console.log('');
  }

  private limitsLine(group: ScalingGroupResponseDto): string {
    const parts: string[] = [];
    parts.push(
      group.limits.hourlyBillingOnly
        ? 'hourly-billed shapes only'
        : chalk.dim('any billing'),
    );
    parts.push(
      group.limits.maxMonthlyCost === null
        ? chalk.dim(`no spending ceiling (${NO_PRICE}, which is not 0)`)
        : `spending ceiling ${formatEurPerMonth(group.limits.maxMonthlyCost, group.currency)} ${chalk.dim('(safety net, always enforced)')}`,
    );
    return parts.join(chalk.dim(' · '));
  }

  /** The limits are in nodes; this is what they cost, as the API priced them. */
  private printCost(group: ScalingGroupResponseDto): void {
    const cost = costLines(group.cost);
    if (!cost) return;
    console.log(`  ${chalk.dim('cost')}       ${chalk.dim(cost.says)}`);
    for (const line of cost.scenarios) {
      console.log(
        `  ${' '.repeat(11)}${line.label.padEnd(46)}${chalk.bold(line.value)}`,
      );
    }
    const ceiling = cost.ceilingStops
      ? chalk.yellow(cost.ceiling)
      : chalk.dim(cost.ceiling);
    console.log(`  ${' '.repeat(11)}${ceiling}`);
    if (group.limits.maxMonthlyCost === null && cost.suggested !== null) {
      console.log(
        chalk.dim(
          `  ${' '.repeat(11)}A ceiling covering the worst case: flui scaling set ${group.name} --max-monthly ${cost.suggested}`,
        ),
      );
    }
    console.log('');
  }

  /**
   * The one question somebody opening this actually has: will this group do
   * anything? Two keys turn the lock — the group's own mode and the grant the
   * installation made — so the answer is the API's sentence, not a rephrasing
   * of the `provision` field printed above it.
   */
  private printActuation(group: ScalingGroupResponseDto): void {
    const acting = describeActuation(group);
    if (!acting) return;
    if (acting.label) {
      const label = acting.attention
        ? chalk.yellow(chalk.bold(acting.label))
        : chalk.bold(acting.label);
      console.log(`  ${'mode'.padEnd(11)}${label}`);
    }
    const verdict = acting.acts
      ? chalk.green(acting.verdict)
      : chalk.yellow(acting.verdict);
    console.log(`  ${'acts'.padEnd(11)}${verdict}`);
    console.log(`  ${' '.repeat(11)}${chalk.dim(acting.says)}`);
  }

  private printPurchase(group: ScalingGroupResponseDto): void {
    const purchase = group.purchase;
    if (!purchase) return;
    const colour = this.purchaseColour(purchase.state);
    console.log(`  ${'new node'.padEnd(11)}${colour(purchase.says)}`);
    const logHint = chalk.dim(
      `install log: flui operation ${purchase.operation.id} --log`,
    );
    console.log(`  ${' '.repeat(11)}${logHint}`);
  }

  private purchaseColour(state: string): (text: string) => string {
    if (state === 'failed') return chalk.red;
    if (state === 'joined') return chalk.green;
    return chalk.cyan;
  }

  private printOrders(orders: StandingOrderResponseDto[]): void {
    if (!orders.length) return;
    console.log('');
    console.log(`  ${chalk.dim('standing orders')}`);
    for (const order of orders) {
      console.log(`    ${order.kind.padEnd(8)}${describeStandingOrder(order)}`);
      this.printDrain(order);
    }
  }

  /**
   * A replacement whose drain is refused waits for a machine it will never buy.
   * Nothing else on this screen tells that apart from patience, so the blockers
   * are named here with what would have to change for each one.
   */
  private printDrain(order: StandingOrderResponseDto): void {
    const drain = describeDrain(order.drainable);
    if (!drain) return;
    const mark = drain.ok ? chalk.green('✔') : chalk.yellow('⚠');
    console.log(`            ${mark} ${chalk.dim(drain.headline)}`);
    for (const blocker of drain.blockers) {
      console.log(`              ${chalk.bold(blocker.what)}`);
      console.log(`                ${chalk.dim(blocker.fix)}`);
    }
  }
}
