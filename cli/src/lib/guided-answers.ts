import chalk from 'chalk';
import {
  ConnectionGuide,
  GuideCommand,
  commandLines,
  doubtAbout,
  fieldsOf,
  foundIn,
  stepLines,
  stepsLeft,
} from './connection-guide';
import { AnswerError, answer, fillMissing } from './credential-answers';
import { CredentialField, CredentialValues } from './installation-providers';
import { confirmPrompt, promptInput } from './prompts';

const QUIET_MS = 300;
const PASTE_ON = '\u001B[?2004h';
const PASTE_OFF = '\u001B[?2004l';
const PASTE_STARTS = '\u001B[200~';
const PASTE_ENDS = '\u001B[201~';

const cancelled = () => new Error('Cancelled.');
const agrees = (question: string, byDefault: boolean) =>
  confirmPrompt(question, byDefault, cancelled);

/** Asks for the values one page of the provider's console at a time. */
export async function guidedAnswers(
  guide: ConnectionGuide,
  fields: CredentialField[],
  given: CredentialValues,
  say: (line: string) => void,
): Promise<CredentialValues> {
  if (guide.needs) say(`\n  ${guide.needs}`);
  const values = { ...given };
  const commanded = !!guide.command && (await wantsCommand(guide.command));
  if (guide.command && commanded) {
    commandLines(guide.command).forEach(say);
    Object.assign(values, await pastedValues(guide.command, fields, say));
  }
  const steps = stepsLeft(guide, values, commanded);
  for (const [i, step] of steps.entries()) {
    stepLines(step, i + 1, steps.length).forEach(say);
    if (step.optional && !(await agrees('  Do this step?', false))) {
      continue;
    }
    const asked = fieldsOf(step, fields, values);
    if (asked.length === 0) {
      await promptInput({
        message: 'Press Enter when it is done',
        allowEmpty: true,
      });
    }
    for (const field of asked) {
      const value = await convincing(field, guide, values, say);
      if (value) values[field.key] = value;
    }
  }
  const forgotten = fields.filter((field) => field.required);
  return fillMissing(forgotten, values, false);
}

function wantsCommand(command: GuideCommand): Promise<boolean> {
  const where = command.open ? 'in the browser' : 'on the server';
  return agrees(`\n  One command ${where} can do it all. Use it?`, true);
}

async function convincing(
  field: CredentialField,
  guide: ConnectionGuide,
  values: CredentialValues,
  say: (line: string) => void,
): Promise<string | undefined> {
  for (;;) {
    const value = await answered(field, say);
    if (value === null) continue;
    const doubt = value && doubtOf(value, field.key, guide.checks, values);
    if (!doubt) return value;
    say(chalk.yellow(`  ${doubt}`));
    if (await agrees('  Use it anyway?', false)) return value;
  }
}

/** Null when the answer was no good and the question has to be asked again. */
async function answered(
  field: CredentialField,
  say: (line: string) => void,
): Promise<string | undefined | null> {
  try {
    return await answer(field, false);
  } catch (error) {
    if (!(error instanceof AnswerError)) throw error;
    say(chalk.yellow(`  ${error.message}`));
    return null;
  }
}

/** Only values with a check are compared: a gateway can also be the DNS. */
function doubtOf(
  value: string,
  key: string,
  checks: ConnectionGuide['checks'],
  values: CredentialValues,
) {
  const twice = Object.entries(values).some(
    ([other, theirs]) => theirs === value && checks?.[other],
  );
  return checks?.[key] && twice
    ? 'You already gave this value for something else.'
    : doubtAbout(value, checks?.[key]);
}

async function pastedValues(
  command: GuideCommand,
  fields: CredentialField[],
  say: (line: string) => void,
): Promise<CredentialValues> {
  const total = Object.keys(command.finds).length;
  const values: CredentialValues = {};
  for (;;) {
    say(
      chalk.dim(
        '  Then paste here everything it printed. It stays hidden. Press Enter to go on.',
      ),
    );
    Object.assign(values, foundIn(await hiddenPaste(), command));
    const labels = fields
      .filter((field) => values[field.key])
      .map((field) =>
        field.secret ? field.label : `${field.label} ${values[field.key]}`,
      );
    say(
      labels.length > 0
        ? chalk.green(
            `  Found ${labels.length} of ${total}: ${labels.join(', ')}.`,
          )
        : chalk.yellow('  None of the values is in there.'),
    );
    if (labels.length === total) return values;
    if (!(await agrees('  Paste it again?', true))) return values;
  }
}

/**
 * Many lines pasted at once, without showing them. A paste ends in Enter too.
 * Terminals say where one starts and ends; in those that do not, only an Enter
 * that comes after a pause closes it.
 */
function hiddenPaste(): Promise<string> {
  const input = process.stdin;
  return new Promise((resolve, reject) => {
    let text = '';
    let last = 0;
    const stop = () => {
      input.off('data', read);
      input.setRawMode(false);
      input.pause();
      process.stdout.write(PASTE_OFF);
    };
    const read = (chunk: Buffer) => {
      const typed = chunk.toString('utf8');
      if (typed === '\u0003') {
        stop();
        reject(cancelled());
        return;
      }
      const marked = text.includes(PASTE_STARTS);
      const closed = marked
        ? text.lastIndexOf(PASTE_ENDS) > text.lastIndexOf(PASTE_STARTS)
        : Date.now() - last > QUIET_MS;
      if (closed && text && /^[\r\n]+$/.test(typed)) {
        stop();
        resolve(text.replaceAll(PASTE_STARTS, '').replaceAll(PASTE_ENDS, '\n'));
        return;
      }
      last = Date.now();
      text += typed.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
    };
    process.stdout.write(PASTE_ON);
    input.setRawMode(true);
    input.resume();
    input.on('data', read);
  });
}
