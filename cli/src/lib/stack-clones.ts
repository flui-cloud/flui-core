import { Args } from '@oclif/core';
import type { Clone, StackCopyClient } from './stack-copy-client';
import { cloneLines, cloneProgress } from './stack-copy-view';
import { follow } from './stack-follow';

export const copyArg = Args.string({
  description: 'The new stack, by name, short name or id',
  required: true,
});

/** What to do about a copy that stopped. */
export function cloneNextStep(
  { state, stackId, copiesDataAgain }: Clone,
  project: string,
): string[] {
  const at = `${stackId} --project ${project}`;
  if (state !== 'failed' && state !== 'needs_check') return [];
  const goOn =
    state === 'needs_check'
      ? `   A release may have left its data half changed. Look at it, and if it is good: flui stack clone retry ${at} --data-checked`
      : `   Go on with: flui stack clone retry ${at}`;
  return [
    '',
    copiesDataAgain
      ? `   The data of the original was removed from it. Have it copied again with: flui stack clone retry ${at} --with-data`
      : goOn,
    `   Or give it up, with everything made for it: flui stack clone abandon ${at}`,
  ];
}

/** Follows a permanent copy until it is done or stops, and says how it ended. */
export async function tellHowCloneEnds(
  copies: StackCopyClient,
  project: { id: string; slug: string },
  stackId: string,
  { json, wait }: { json: boolean; wait: boolean },
  log: (line: string) => void,
): Promise<boolean> {
  const read = () => copies.cloning(project.id, stackId);
  const settled = wait
    ? await follow(
        read,
        { settled: (c) => c.state !== 'making', say: cloneProgress },
        { quiet: json },
      )
    : null;
  const now = settled ?? (await read());
  if (json) {
    log(JSON.stringify(now, null, 2));
  } else {
    for (const line of [
      ...cloneLines(now),
      ...cloneNextStep(now, project.slug),
    ]) {
      log(line);
    }
    if (now.state === 'making' || now.state === 'leaving') {
      log(
        `\n   ${wait ? 'It is taking long, and goes on by itself.' : 'It goes on by itself.'} Follow it with: flui stack clone status ${stackId} --project ${project.slug}`,
      );
    }
    log('');
  }
  return wait ? now.state === null : true;
}

/** The stack goes last: once it is not found, everything made for it is gone. */
export const goneWhenMissing = (error: { statusCode?: number }): 'gone' => {
  if (error.statusCode === 404) return 'gone';
  throw error;
};
