/**
 * `flui --profile <name> <command>`: a profile given before the command picks
 * the installation for that run only. After the command the flag stays the
 * command's own, since some commands give `--profile` a meaning of their own.
 */
export function takeGlobalProfile(argv: readonly string[]): {
  argv: string[];
  profile?: string;
} {
  const [first, second, ...rest] = argv;
  if (first === '--profile' && second && !second.startsWith('-')) {
    return { argv: rest, profile: second };
  }
  if (first?.startsWith('--profile=') && first.length > '--profile='.length) {
    return {
      argv: argv.slice(1),
      profile: first.slice('--profile='.length),
    };
  }
  return { argv: [...argv] };
}
