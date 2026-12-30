import { Args, Flags } from '@oclif/core';
import type { Delivery } from './stack-preview-client';

export const stackArg = Args.string({
  description: 'Stack name, short name or id',
  required: true,
});

export const forkClusterFlag = Flags.string({
  description:
    'The only cluster their code runs on, by name or id: not the one of the stack, nor the one Flui runs on',
  required: true,
});

export const viaFlag = Flags.custom<NonNullable<Delivery>>({
  options: ['push', 'pull-request'],
  description:
    'How the workflow for forks changes in the repository: committed to its default branch, or proposed in a pull request for somebody to merge (default: push)',
})();
