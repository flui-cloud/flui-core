import { ConnectionGuide } from './connection-guide';
import { AnswerFlags, canAsk, collectAnswers } from './collected-answers';
import { CredentialField } from './installation-providers';
import { selectWithArrows } from './prompts';

export interface StorageKeyRegion {
  id: string;
  name: string;
  price?: string;
  optIn?: boolean;
}

/** What the installation asks for to connect a key for backups. */
export interface StorageKeyForm {
  provider: string;
  name: string;
  fields: CredentialField[];
  regions: StorageKeyRegion[];
  /** Absent where the installation does not say where the storage can be. */
  defaultRegion?: string;
  /** How long the provider can take to accept a key just made. */
  settlesInSeconds?: number;
  guide?: ConnectionGuide;
}

export interface StorageKeyInput {
  accessKey: string;
  secretKey: string;
  region?: string;
  settings?: Record<string, string>;
}

export async function askStorageKey(
  form: StorageKeyForm,
  flags: AnswerFlags & { region?: string },
  say: (line: string) => void,
): Promise<StorageKeyInput> {
  const region = flags.region ?? (await whichRegion(form, canAsk(flags)));
  const { accessKey, secretKey, ...settings } = await collectAnswers(
    form,
    flags,
    say,
  );
  return {
    accessKey,
    secretKey,
    ...(region ? { region } : {}),
    ...(Object.keys(settings).length > 0 ? { settings } : {}),
  };
}

async function whichRegion(
  { name, regions, defaultRegion }: StorageKeyForm,
  ask: boolean,
): Promise<string | undefined> {
  if (!ask || regions.length < 2) return defaultRegion;
  const isDefault = ({ id }: StorageKeyRegion) => id === defaultRegion;
  const offered = [
    ...regions.filter(isDefault),
    ...regions.filter((region) => !isDefault(region)),
  ];
  const chosen = await selectWithArrows(
    `Where at ${name} should backups be kept?`,
    offered.map((region) => ({ label: regionLabel(region) })),
  );
  if (chosen < 0) throw new Error('No key was connected.');
  return offered[chosen].id;
}

export function regionLabel({
  id,
  name,
  price,
  optIn,
}: StorageKeyRegion): string {
  const cost = price ? `, ${price} before tax` : '';
  const first = optIn ? ', turn it on in your account first' : '';
  return `${name} (${id})${cost}${first}`;
}
