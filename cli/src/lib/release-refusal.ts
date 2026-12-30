export const APP_BEING_DELETED_CODE = 'APP_BEING_DELETED';

const WHAT_NEXT =
  'Wait until "flui app list" no longer shows it, then create it again.';

/** The server's refusal with what to do about it, or null for any other error. */
export function beingDeletedMessage(
  code: string | null,
  message?: string,
): string | null {
  if (code !== APP_BEING_DELETED_CODE) return null;
  return `${message ?? 'The application is being deleted.'} ${WHAT_NEXT}`;
}

export function isLeavingStatus(status: string | undefined): boolean {
  return ['deleting', 'deleted'].includes((status ?? '').toLowerCase());
}
