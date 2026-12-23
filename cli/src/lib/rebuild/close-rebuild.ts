import * as fs from 'node:fs';
import * as path from 'node:path';
import chalk from 'chalk';
import { confirmPrompt } from '../prompts';
import { RebuildJournal, RebuildRecord } from './rebuild-record';
import { leftoverAdvice } from './rebuild-stop';

/** The last step: the downloaded backup goes, after asking, and the record closes. */
export async function closeRebuild(
  record: RebuildRecord,
  yes: boolean,
  log: (line: string) => void,
): Promise<void> {
  const downloaded = [
    record.steps.find?.facts?.bundle,
    record.steps.find?.facts?.dump,
  ].filter((f): f is string => !!f && fs.existsSync(f));
  if (downloaded.length) {
    const remove =
      yes ||
      (await confirmPrompt(
        `   Delete the downloaded backup (${downloaded.map((f) => path.basename(f)).join(', ')})? It stays in its bucket.`,
        true,
      ));
    if (remove) {
      for (const f of downloaded) fs.rmSync(f, { force: true });
      removeIfEmpty(path.dirname(downloaded[0]));
    }
  }
  log(chalk.dim(`   ${leftoverAdvice(record)}`));
  new RebuildJournal().close();
}

function removeIfEmpty(dir: string): void {
  try {
    if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  } catch {
    /* a folder left behind holds nothing of the backup */
  }
}
