import { spawn } from 'node:child_process';
import { openProfileKey } from '../vault/open-profile-key';

/** The steps of a rebuild run against this profile from here on. */
export async function useProfile(profile: string): Promise<void> {
  if (process.env.FLUI_PROFILE === profile) return;
  process.env.FLUI_PROFILE = profile;
  await openProfileKey(profile);
}

/** Every step runs as a child: a command that reaches the platform ends its own process when it is done. */
export function flui(id: string, args: string[]): Promise<number> {
  return runChild([...id.split(':'), ...args], process.env);
}

export function runChild(
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [process.argv[1], ...args], {
      stdio: 'inherit',
      env,
    });
    child.on('error', reject);
    child.on('exit', (code) => resolve(code ?? 1));
  });
}
