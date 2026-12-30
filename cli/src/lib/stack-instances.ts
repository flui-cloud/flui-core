import { ProjectItem } from './project-client';
import { StackClient } from './stack-client';
import { Instance, InstanceDetail, StackCopyClient } from './stack-copy-client';
import { instanceLines, instanceProgress } from './stack-copy-view';
import { follow } from './stack-follow';
import { findSavedStack } from './stack-refs';

export interface Opened {
  stacks: StackClient;
  copies: StackCopyClient;
  project: ProjectItem;
}

export async function openProject(
  ref?: string,
  stacks = StackClient.fromConfig(),
): Promise<Opened> {
  const project = await stacks.project(ref);
  return { stacks, copies: StackCopyClient.of(stacks), project };
}

/** Those of one stack, or of every stack of the project. */
export async function instancesOf(
  { stacks, copies, project }: Opened,
  stack?: string,
  removed = false,
): Promise<Instance[]> {
  const all = await stacks.list(project.id);
  const which = stack
    ? [findSavedStack(all, stack)]
    : all.filter((s) => s.saved);
  const found = await Promise.all(
    which.map((s) => copies.list(project.id, s.id, { removed })),
  );
  return found.flat();
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const same = (a: string | null, b: string) =>
  a?.toLowerCase() === b.toLowerCase();

/** One instance by its code, its key, its name or its id. */
export async function findInstance(
  opened: Opened,
  ref: string,
): Promise<Instance> {
  if (UUID.test(ref)) return opened.copies.get(opened.project.id, ref);
  const all = await instancesOf(opened);
  const byCode = all.find((i) => same(i.code, ref));
  if (byCode) return byCode;
  const found = all.filter((i) => i.originKey === ref || same(i.name, ref));
  if (found.length === 1) return found[0];
  throw new Error(
    found.length
      ? `More than one temporary instance goes by "${ref}". Use the code: ${found.map((i) => i.code).join(', ')}`
      : `No temporary instance "${ref}" in ${opened.project.name}. See them with: flui stack instance list. One whose stack is gone is found by its id only.`,
  );
}

const ON_ITS_WAY = new Set(['requested', 'preparing']);

/** Follows an instance until it is ready or stops. Null when that takes too long. */
export function untilPrepared(
  { copies, project }: Opened,
  id: string,
  quiet: boolean,
): Promise<InstanceDetail | null> {
  return follow(
    () => copies.get(project.id, id),
    { settled: (i) => !ON_ITS_WAY.has(i.state), say: instanceProgress },
    { quiet },
  );
}

/** How a command names an instance: a person may have several projects. */
export const named = ({ project }: Opened, { code }: Pick<Instance, 'code'>) =>
  `${code} --project ${project.slug}`;

/** The last commit of its pull request may be the correction. */
const orItsLastCommit = (
  { project }: Opened,
  { stackId, origin }: InstanceDetail,
): string => {
  const pull = origin?.pullRequest;
  return stackId && pull
    ? `\n   If its pull request has a newer commit, run that one on it instead: flui stack preview request ${stackId} ${pull.number} --repository ${pull.repository} --project ${project.slug} --data-checked`
    : '';
};

/** What to do about one that did not get ready. */
export function nextStep(
  opened: Opened,
  instance: InstanceDetail,
): string | null {
  const { state } = instance;
  const ref = named(opened, instance);
  if (instance.realData?.state === 'cleared') {
    return `   Ask for the data of the original again: flui stack instance recreate-data ${ref} --with-data\n   To start with none: flui stack instance recreate-data ${ref}`;
  }
  if (state === 'needs_check') {
    return `   A release may have left its data half changed. Look at it, and if it is good: flui stack instance retry ${ref} --data-checked${orItsLastCommit(opened, instance)}${instance.data?.savedAt ? `\n   To go back to what was saved: flui stack instance restore-data ${ref}` : ''}\n   To start its data again from nothing: flui stack instance recreate-data ${ref}`;
  }
  if (state === 'asleep') {
    return `   Wake it with: flui stack instance wake ${ref}`;
  }
  if (state === 'ready' && instance.addresses?.length) {
    return `   To call it from a test: flui stack instance access ${ref}`;
  }
  return state === 'failed'
    ? `   Try again with: flui stack instance retry ${ref}`
    : null;
}

interface Told {
  json: boolean;
  wait: boolean;
  /** Added to what json prints. */
  more?: object;
}

/**
 * Follows what was asked of an instance and says how it ended. Answers whether
 * the command succeeded: asked, when nobody waits; ready, when somebody does.
 */
export async function tellHowItEnds(
  opened: Opened,
  id: string,
  { json, wait, more }: Told,
  log: (line: string) => void,
): Promise<boolean> {
  const settled = wait ? await untilPrepared(opened, id, json) : null;
  const now = settled ?? (await opened.copies.get(opened.project.id, id));
  if (json) {
    log(JSON.stringify({ ...now, ...more }, null, 2));
  } else {
    for (const line of instanceLines(now)) log(line);
    const next = nextStep(opened, now);
    if (next) log(`\n${next}`);
    if (!settled) {
      log(
        `\n   ${wait ? 'It is taking long, and goes on by itself.' : 'It goes on by itself.'} Follow it with: flui stack instance show ${named(opened, now)}`,
      );
    }
    log('');
  }
  return wait ? now.state === 'ready' : true;
}
