export const NOTHING_CHANGED =
  'Nothing in it was changed: check that it answers, then restore again.';

export const STORAGE_UNREAD = `The backup storage could not be read, so nothing was restored. ${NOTHING_CHANGED}`;

export const NOT_LAID_DOWN =
  'The backup could not be laid down in the new database.';

/** For what looks like nothing there and may be a storage that did not answer. */
export const mayBeUnread = (said: string): string =>
  `${said.split('. ')[0].replace(/\.$/, '')}, or it did not answer. ${NOTHING_CHANGED}`;
