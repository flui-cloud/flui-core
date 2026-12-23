import { ProfileManager } from './profile-manager';

/**
 * A command to show a person. With more than one profile on this computer it
 * names the one it must run against, so copying it never lands on another
 * installation.
 */
export function fluiCommand(command: string, profile?: string): string {
  const target = profile ?? ProfileManager.getActiveProfile();
  return ProfileManager.listProfiles().length > 1
    ? `flui --profile ${target} ${command}`
    : `flui ${command}`;
}

/** Every `flui` in a shown command line, named for `profile` when it must be. */
export function profiled(line: string, profile: string): string {
  if (ProfileManager.listProfiles().length <= 1) return line;
  return line.replaceAll(
    /(^|[\s(])flui (?!--profile )/g,
    `$1flui --profile ${profile} `,
  );
}
