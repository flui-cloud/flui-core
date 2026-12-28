import { Flags } from '@oclif/core';

export const projectFlag = Flags.string({
  description: 'Project slug, id or name (default: the only one you have)',
});

export const sharedFlags = {
  shared: Flags.string({
    multiple: true,
    description:
      'Something the stack uses but does not own, as name=application. For another project: name=project/application',
  }),
  'shared-address': Flags.string({
    multiple: true,
    description:
      'Something outside this installation the stack uses, as name=host or name=URL. Never with a password in it',
  }),
  ask: Flags.string({
    multiple: true,
    description:
      'Name of a shared dependency that a copy of the stack must be told what to use for, instead of using the same one',
  }),
};
