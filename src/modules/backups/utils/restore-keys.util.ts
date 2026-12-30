/** A deploy leaves in the configuration what it does not set, so it would not take them away. */
export const keysKept = (cause: string): string =>
  `The data is back, but the keys of the backup storage could not be taken from the new database: ${cause.replace(/(?<![.\s])[.\s]*$/, '.')} ` +
  'Delete it and restore again before anyone else is given access to it.';
