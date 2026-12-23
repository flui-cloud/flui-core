import chalk from 'chalk';
import { fluiCommand } from './flui-command';
import type { RecoveryCopyRecord } from './vault/sealed-platform-identity';

export interface Condition {
  id: string;
  ok: boolean;
  says: string;
  fix?: string;
}

export interface WorkstationState {
  vaultRecipient: string | null;
  policy: { id: string; recipient: string | null } | null;
  recovery: RecoveryCopyRecord | null;
}

/**
 * What only this workstation can see: whether its vault holds the key the
 * platform backup is sealed to, and whether a recovery copy of that key was
 * written for the day this machine is gone.
 */
export function workstationConditions(state: WorkstationState): Condition[] {
  return [keyCondition(state), recoveryCondition(state)];
}

function keyCondition({ vaultRecipient, policy }: WorkstationState): Condition {
  if (!vaultRecipient) {
    return {
      id: 'vault-key',
      ok: false,
      says: 'Your vault holds no platform backup key',
      fix: fluiCommand('backup platform setup'),
    };
  }
  if (policy?.recipient && policy.recipient !== vaultRecipient) {
    return {
      id: 'vault-key',
      ok: false,
      says: 'The platform backup is sealed to a key your vault does not hold',
      fix: fluiCommand('backup platform setup'),
    };
  }
  return {
    id: 'vault-key',
    ok: true,
    says: 'Your vault holds the platform backup key',
  };
}

function recoveryCondition({
  vaultRecipient,
  recovery,
}: WorkstationState): Condition {
  if (!vaultRecipient) {
    return {
      id: 'recovery-copy',
      ok: false,
      says: 'No recovery copy of the key exists yet',
      fix: fluiCommand('backup platform setup'),
    };
  }
  if (!recovery) {
    return {
      id: 'recovery-copy',
      ok: false,
      says: 'No recovery copy of the key is recorded on this workstation',
      fix: fluiCommand('backup platform setup'),
    };
  }
  if (recovery.recipient !== vaultRecipient) {
    return {
      id: 'recovery-copy',
      ok: false,
      says: `The recovery copy written ${recovery.writtenAt.slice(0, 10)} holds an older key`,
      fix: fluiCommand(`backup platform init --out ${recovery.path} --force`),
    };
  }
  return {
    id: 'recovery-copy',
    ok: true,
    says: `A recovery copy was written ${recovery.writtenAt.slice(0, 10)} to ${recovery.path}; keep it off this machine`,
  };
}

/** Unknown unless the installation answered too: the workstation sees only its own part. */
export function readinessVerdict(
  conditions: Condition[],
  installationAnswered: boolean,
): boolean | null {
  if (conditions.some((c) => !c.ok)) return false;
  return installationAnswered ? true : null;
}

export function readinessLines(
  conditions: Condition[],
  installationAnswered: boolean,
): string[] {
  const verdict = readinessVerdict(conditions, installationAnswered);
  const answer = {
    true: chalk.green('yes'),
    false: chalk.red('no'),
    null: chalk.yellow('not known'),
  }[String(verdict) as 'true' | 'false' | 'null'];
  const lines = [
    `   ${chalk.bold('Could Flui be rebuilt from its backup?')} ${answer}`,
  ];
  for (const c of conditions) {
    lines.push(`      ${c.ok ? chalk.green('✓') : chalk.red('✗')} ${c.says}`);
    if (!c.ok && c.fix) lines.push(chalk.dim(`          ${c.fix}`));
  }
  return lines;
}
