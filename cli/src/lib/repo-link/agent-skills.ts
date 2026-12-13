import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { SERVER_NAME } from './agent-files';
import { FileOutcome, readText, removeFile, settle } from './repo-files';

export const SKILL_DIRS = [
  ['.agents', 'skills', SERVER_NAME],
  ['.claude', 'skills', SERVER_NAME],
];
const SKILL_IGNORE = '*\n';

export function writeSkills(
  root: string,
  content: string,
  local: boolean,
): FileOutcome[] {
  const outcomes: FileOutcome[] = [];
  const body = content.endsWith('\n') ? content : `${content}\n`;
  for (const parts of SKILL_DIRS) {
    const dir = join(root, ...parts);
    const skill = join(dir, 'SKILL.md');
    outcomes.push(settle(skill, readText(skill), body, root));
    const ignore = join(dir, '.gitignore');
    const current = readText(ignore);
    if (local) outcomes.push(settle(ignore, current, SKILL_IGNORE, root));
    else if (current === SKILL_IGNORE)
      outcomes.push(settle(ignore, current, null, root));
  }
  return outcomes;
}

export function removeSkills(root: string): FileOutcome[] {
  const outcomes: FileOutcome[] = [];
  for (const parts of SKILL_DIRS) {
    const dir = join(root, ...parts);
    const ignore = join(dir, '.gitignore');
    if (readText(ignore) === SKILL_IGNORE) rmSync(ignore, { force: true });
    const removed = removeFile(root, join(dir, 'SKILL.md'));
    if (removed) outcomes.push(removed);
  }
  return outcomes;
}
