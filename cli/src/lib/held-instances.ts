import chalk from 'chalk';
import { confirmByTypingPrompt } from './prompts';
import { follow } from './stack-follow';
import type { StackCopyClient } from './stack-copy-client';

/** A temporary instance that keeps a project or a stack from going. */
export interface HeldInstance {
  id: string;
  name: string;
  state: string;
}

/**
 * The instances a refusal names and a person may agree to lose. Those given up
 * halfway come with what they left, and no answer removes them.
 */
export function heldBy(error: unknown): HeldInstance[] {
  const { statusCode, details } = error as {
    statusCode?: number;
    details?: { instances?: Array<HeldInstance & { remains?: unknown }> };
  };
  const named = details?.instances;
  if (statusCode !== 409 || !Array.isArray(named)) return [];
  return named.some((i) => i.remains) ? [] : named;
}

export const removeInstancesHelp =
  'Also remove its temporary instances, with the data inside them. Without it they are listed and you are asked';

/**
 * Whether the instances named go too. They are always listed first. Agreeing to
 * delete a project or a stack is not agreeing to this: `--yes` does not answer.
 */
export async function confirmInstancesToo(
  held: HeldInstance[],
  what: { name: string; refusal: string; agreed: boolean; quiet?: boolean },
  log: (line: string) => void,
): Promise<boolean> {
  const one = held.length === 1;
  if (!what.quiet) {
    log(
      `\n   ${chalk.bold(what.name)} has ${one ? 'a temporary instance' : `${held.length} temporary instances`}:`,
    );
    for (const { name, state } of held) log(`     ${name}  ${state}`);
    log(
      chalk.yellow(
        `\n   ${one ? 'It is removed with the data inside it' : 'They are removed with the data inside them'}, which cannot be recovered.`,
      ),
    );
  }
  if (what.agreed) return true;
  if (what.quiet || !process.stdin.isTTY) {
    throw new Error(
      `${what.refusal} To have that done here: --remove-instances`,
    );
  }
  return confirmByTypingPrompt(
    `   To remove ${one ? 'it' : 'them'} too, type ${chalk.bold(what.name)}`,
    what.name,
  );
}

const STUCK = new Set(['removal_blocked', 'abandoned']);

/** Reads each one until it is gone. Answers with those that do not go. */
export async function waitUntilGone(
  copies: Pick<StackCopyClient, 'get'>,
  projectId: string,
  leaving: HeldInstance[],
  quiet = false,
): Promise<HeldInstance[]> {
  const read = () =>
    Promise.all(leaving.map((i) => copies.get(projectId, i.id)));
  const last = await follow(
    read,
    {
      settled: (all) =>
        all.every((i) => i.state === 'removed' || STUCK.has(i.state)),
      say: (all) =>
        `Removing: ${all
          .filter((i) => i.state !== 'removed')
          .map((i) => i.name)
          .join(', ')}`,
    },
    { quiet },
  );
  return (last ?? (await read())).filter((i) => i.state !== 'removed');
}
