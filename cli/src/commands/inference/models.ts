import { Command, Flags } from '@oclif/core';
import chalk from 'chalk';
import { ModelAccessClient } from '../../lib/model-access-client';
import {
  limitsText,
  monthText,
  sourceTitle,
  withheldLines,
} from '../../lib/model-access-view';
import { resolveClusterRef } from '../../lib/resolve-cluster';

const GATEWAY = {
  none: 'not installed: the first application that is given a model installs it',
  starting: 'being installed',
  running: 'running',
  failed: 'not working',
};

export default class InferenceModels extends Command {
  static readonly description =
    'The models the applications of a cluster can use, where each one answers from, and which applications use them';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %>',
    '<%= config.bin %> <%= command.id %> --cluster production',
  ];

  static readonly flags = {
    cluster: Flags.string({ char: 'c', description: 'Cluster name or ID' }),
    json: Flags.boolean({ description: 'Output as JSON', default: false }),
  };

  async run(): Promise<void> {
    const { flags } = await this.parse(InferenceModels);
    const cluster = await resolveClusterRef(flags.cluster);
    const models = await ModelAccessClient.fromConfig().onCluster(cluster.id);
    if (flags.json) {
      this.log(JSON.stringify(models, null, 2));
      return;
    }

    this.log('');
    if (!models.sources.length) {
      this.log(
        '   No models yet. Connect a provider with `flui inference connect`, or install a model server from the catalog.',
      );
    }
    for (const source of models.sources) {
      this.log(`   ${chalk.bold(sourceTitle(source))}`);
      for (const model of source.models) this.log(`     ${model}`);
      if (source.problem) this.log(chalk.yellow(`     ${source.problem}`));
      else if (!source.models.length) {
        this.log(
          chalk.dim(
            '     No model yet. One that is still downloading shows up here when it is ready.',
          ),
        );
      }
      this.log('');
    }
    for (const line of withheldLines(models)) {
      this.log(chalk.dim(`   ${line}`));
      this.log('');
    }
    this.log(`   ${chalk.bold('Gateway')}  ${GATEWAY[models.gateway]}`);
    for (const access of models.applications) {
      const name = access.applicationName ?? access.applicationId;
      this.log(
        `     ${name}: ${access.models.join(', ')}  ${chalk.dim([limitsText(access), monthText(access)].filter(Boolean).join(', '))}`,
      );
      if (access.reason) this.log(chalk.yellow(`       ${access.reason}`));
    }
    this.log('');
  }
}
