import { printContextBanner } from './context-banner';
import { confirmPrompt } from './prompts';
import {
  RealDataFlags,
  assertConfirmed,
  choicesIn,
  confirmRealData,
  confirmedBy,
  dataKeysIn,
  databasesIn,
} from './stack-real-data';
import { realDataPlanLines } from './stack-copy-view';
import type { InstanceDetail } from './stack-copy-client';
import { findInstance, openProject, tellHowItEnds } from './stack-instances';

export interface RenewFlags {
  project?: string;
  yes: boolean;
  'no-wait': boolean;
  output: string;
}

/** Data that is thrown away and made again, from nothing or from what was saved. */
export async function renewInstanceData(
  ref: string,
  flags: RenewFlags,
  {
    from,
    warning,
  }: {
    from: 'recreate' | 'restore';
    warning: (instance: InstanceDetail) => string[];
  },
  log: (line: string) => void,
): Promise<boolean> {
  const json = flags.output === 'json';
  if (json && !flags.yes) {
    throw new Error('-o json asks nothing: add --yes.');
  }
  if (!json) printContextBanner();
  const opened = await openProject(flags.project);
  const { copies, project } = opened;
  const { id } = await findInstance(opened, ref);
  const instance = await copies.get(project.id, id);
  const lines = warning(instance);
  if (!json) {
    log('');
    for (const line of lines) log(`   ${line}`);
    log('');
  }
  if (!flags.yes && !(await confirmPrompt('   Go on?', false))) {
    log('\n   Nothing changed.\n');
    return true;
  }
  await copies.renewData(project.id, id, from);
  return tellHowItEnds(opened, id, { json, wait: !flags['no-wait'] }, log);
}

/** The same with the data of the original, as it is now or from a backup. */
export async function renewWithRealData(
  ref: string,
  flags: RenewFlags & RealDataFlags,
  log: (line: string) => void,
): Promise<boolean> {
  const json = flags.output === 'json';
  if (json && !flags.yes) {
    throw new Error('-o json asks nothing: add --yes.');
  }
  assertConfirmed(flags);
  const asked = { dataKeys: dataKeysIn(flags), databases: databasesIn(flags) };
  if (!json) printContextBanner();
  const opened = await openProject(flags.project);
  const { copies, project } = opened;
  const { id, name } = await findInstance(opened, ref);
  let said = confirmedBy(flags);
  const planned = () => copies.planDataAgain(project.id, id, { ...asked });
  if (!json) {
    const plan = await planned();
    log('');
    log(
      `   Everything written in the databases and volumes of ${name} is lost, and the data of the original takes its place.`,
    );
    for (const line of realDataPlanLines(plan)) log(line);
    log('');
    if (plan.refused.length) return false;
    said = await confirmRealData(plan, flags);
    if (!said) {
      log('\n   Nothing changed.\n');
      return true;
    }
  } else {
    asked.databases = choicesIn(await planned(), asked.databases);
  }
  await copies.recreateWithData(project.id, id, { ...asked, ...said });
  return tellHowItEnds(opened, id, { json, wait: !flags['no-wait'] }, log);
}
