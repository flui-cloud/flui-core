import { z } from 'zod';

const enc = encodeURIComponent;

export const stackAt = (projectId: string, stackId: string) =>
  `/projects/${enc(projectId)}/stacks/${enc(stackId)}`;

export const instanceAt = (projectId: string, instanceId: string) =>
  `/projects/${enc(projectId)}/stack-instances/${enc(instanceId)}`;

export const projectId = z.uuid().describe('Project id, from project_list.');

export const stackId = z
  .uuid()
  .describe(
    'Id of a saved stack, from stack_list: one listed with saved true.',
  );

export const copyId = z
  .uuid()
  .describe('Id of the NEW stack, as stack_clone answered it.');

export const instanceId = z
  .uuid()
  .describe('Id of the temporary instance, from stack_instance_list.');

export const component = z.string().min(1).max(255);

export const versions = z
  .array(
    z.object({
      component: component.describe('The component, by its name in the stack.'),
      from: z.enum(['branch', 'tag', 'commit', 'pull_request', 'artifact']),
      ref: z
        .string()
        .min(1)
        .max(500)
        .describe(
          'The branch, tag, commit, pull request number, or image digest (sha256:…) for artifact.',
        ),
    }),
  )
  .min(1)
  .max(100);

/** There is no place for a value here: an argument is read by the model. */
const answers = z
  .array(
    z.object({
      component,
      name: z
        .string()
        .min(1)
        .max(255)
        .describe('The variable or field, as the plan lists it.'),
      use: z
        .enum(['source', 'nothing'])
        .describe(
          'source: the copy may use the same outside address as the original. nothing: the copy goes without it.',
        ),
    }),
  )
  .max(1000)
  .optional()
  .describe(
    'What the user said of the entries of toConfirm and needed. Never a value: the plan description says how a value is given.',
  );

const dependencyChoices = z
  .array(
    z.object({
      name: component.describe('The shared dependency, by its name.'),
      applicationId: z
        .uuid()
        .optional()
        .describe('The application the copy uses. Give this or address.'),
      address: z
        .string()
        .max(500)
        .optional()
        .describe('A host or URL. Never with a user, a password or a query.'),
    }),
  )
  .max(100)
  .optional()
  .describe('For each shared dependency the stack asks a copy about.');

const choices = {
  versions: versions
    .optional()
    .describe(
      'Components that should run another version, already built. The others run what the stack runs now.',
    ),
  dependencyChoices,
  answers,
};

export const network = z
  .object({
    mode: z
      .enum(['open', 'listed', 'closed'])
      .describe(
        'open: the internet. listed: only addresses. closed: nothing outside of its own applications and what its stack shares with it.',
      ),
    addresses: z
      .array(
        z.object({
          address: z
            .string()
            .min(1)
            .max(50)
            .describe(
              'An IPv4 address or range, as 198.51.100.7 or 198.51.100.0/24. Never a name: ask the user for the addresses, and do not guess them.',
            ),
          ports: z
            .array(
              z.object({
                port: z.number().int().min(1).max(65535),
                protocol: z.enum(['TCP', 'UDP']),
              }),
            )
            .min(1)
            .max(10),
        }),
      )
      .max(10)
      .optional()
      .describe('Only with listed, which needs at least one.'),
  })
  .optional();

export const instanceInput = {
  projectId,
  stackId,
  ...choices,
  clusterId: z
    .uuid()
    .optional()
    .describe('From cluster_list. The cluster of the stack when left out.'),
  expiresAt: z.iso
    .datetime({ offset: true })
    .optional()
    .describe(
      'When it goes away by itself, as an ISO date and time. When left out, after the hours its stack says, else three days from now, or sooner if the limits say so. Send the same one again after an approval.',
    ),
  originKey: z
    .string()
    .min(1)
    .max(255)
    .optional()
    .describe(
      'A key of your own for this piece of work, such as checkout-42. Asked again with it you get the same instance back instead of another one.',
    ),
  network: network.describe(
    'What it reaches, fixed when it is made. Left out it is what the stack says, else open, or closed for a pull request. With data or a key of the original it is always closed. network.means of the plan says what that lets it reach: tell the user.',
  ),
  signIn: z
    .boolean()
    .optional()
    .describe(
      'false gives it addresses anybody can open without signing in, and asks for an approval every time. Only when the USER asked for that in so many words, and where openAddresses of the limits is true. Left out it is what the stack says, else true, and true for one that shares applications with the stack. usedByAnybody of the plan names those: say them to the user before asking for false.',
    ),
};

export const cloneInput = {
  projectId,
  stackId,
  name: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .describe('What the new stack is called, once in its project.'),
  toProjectId: z
    .uuid()
    .optional()
    .describe('The project the copy goes to. The same one when left out.'),
  clusterId: z
    .uuid()
    .optional()
    .describe(
      'The cluster the copy runs on. The one of the original when left out.',
    ),
  ...choices,
};

export const dataChecked = z
  .boolean()
  .optional()
  .describe(
    'Only after a PERSON looked at the data and told you it is good. Never decide it yourself. It asks for an approval every time.',
  );

export const GIVE_VALUES =
  'Never ask the user for the value of a variable in the conversation: leave it empty, and once the copy lists its components call app_variable_request with the applicationId, which has the person type it where you cannot see it. The user can also run the command themselves, which asks for the values: ';
