/**
 * A script given to a container in its `command` or its `args` gets there with
 * every `$$` made into a `$`, so the number of its own shell is lost to it.
 * One it reads from a file gets there as it is.
 */
export const asWritten = (script: string): string =>
  script.replaceAll('$$', () => '$$$$');
