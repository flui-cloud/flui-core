import chalk from 'chalk';
import { ConnectionGuide } from './connection-guide';
import { fillMissing, given, pipedTogether } from './credential-answers';
import { guidedAnswers } from './guided-answers';
import { CredentialField, CredentialValues } from './installation-providers';
import { stdinRequested } from './stdin-value';

export interface AnswerFlags {
  field?: string[];
  file?: string[];
  stdin: boolean;
}

/** Whether a person is there to be asked. */
export function canAsk(flags: AnswerFlags): boolean {
  return process.stdin.isTTY && !flags.stdin && !stdinRequested();
}

/** From the flags and standard input first; the rest is asked, step by step where the provider has a guide. */
export async function collectAnswers(
  asked: {
    fields: CredentialField[];
    guide?: ConnectionGuide;
    documentationUrl?: string;
  },
  flags: AnswerFlags,
  say: (line: string) => void,
): Promise<CredentialValues> {
  const { fields, guide, documentationUrl } = asked;
  const values = given(flags, fields);
  const piped = flags.stdin || stdinRequested();
  const secrets = fields.filter((f) => f.secret && values[f.key] === undefined);
  if (piped && secrets.length > 1) {
    return fillMissing(fields, { ...values, ...pipedTogether(fields) }, false);
  }
  if (canAsk(flags)) {
    if (guide) return guidedAnswers(guide, fields, values, say);
    if (documentationUrl) {
      say(chalk.dim(`\n  Where to create the key: ${documentationUrl}\n`));
    }
  }
  return fillMissing(fields, values, piped);
}
