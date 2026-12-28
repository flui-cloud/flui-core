import { confirmPrompt, promptMaskedInput } from './prompts';
import type { CopyAnswer, InstancePlan } from './stack-copy-client';

type Asked = Pick<InstancePlan, 'needed' | 'toConfirm'>;

/**
 * Asks, one by one, what only a person can say of a copy. A value is typed
 * unseen; left empty, the copy goes without it.
 */
export async function askWhatIsMissing(plan: Asked): Promise<CopyAnswer[]> {
  const answers: CopyAnswer[] = [];
  for (const { component, variable, reason } of plan.needed) {
    const value = await promptMaskedInput(
      `   ${component}: ${variable}. ${reason} Its value in the copy (Enter to leave it empty)`,
    );
    answers.push(
      value
        ? { component, name: variable, use: 'value', value }
        : { component, name: variable, use: 'nothing' },
    );
  }
  for (const { component, field, variable } of plan.toConfirm) {
    const same = await confirmPrompt(
      `   ${component}: ${variable ?? field} points outside the stack. May the copy use the same address as the original?`,
      false,
    );
    if (same) {
      answers.push({ component, name: variable ?? field, use: 'source' });
      continue;
    }
    // What is not in a variable can only be kept as it is.
    if (!variable) continue;
    const value = await promptMaskedInput(
      `   ${component}: ${variable}. Another address for the copy (Enter to leave it empty)`,
    );
    answers.push(
      value
        ? { component, name: variable, use: 'value', value }
        : { component, name: variable, use: 'nothing' },
    );
  }
  return answers;
}

/** The plan, made again when what it asks for was answered. */
export async function filledPlan<T extends Asked>(
  planned: () => Promise<T>,
  answers: CopyAnswer[],
  asks: (plan: T) => boolean,
): Promise<T> {
  const plan = await planned();
  if (!asks(plan)) return plan;
  const given = await askWhatIsMissing(plan);
  if (!given.length) return plan;
  answers.push(...given);
  return planned();
}
