/**
 * What the guards learn about a request that the audit record needs, left on
 * the request because the guards run after the audit middleware has attached
 * itself and before the response it waits for.
 */
export const AUDIT_PERMISSION = Symbol('audit.permission');
export const AUDIT_DATA_ACCESS = Symbol('audit.dataAccess');
export const AUDIT_READ = Symbol('audit.read');

export interface AuditableRequest {
  [AUDIT_PERMISSION]?: string;
  [AUDIT_DATA_ACCESS]?: boolean;
  [AUDIT_READ]?: Record<string, string>;
}

export function noteAuditPermission(req: object, permission: string): void {
  (req as AuditableRequest)[AUDIT_PERMISSION] = permission;
}

/** `read` says whose data it was when the route does not: only ids, never a value. */
export function noteDataAccess(
  req: object,
  read?: Record<string, string>,
): void {
  const noted = req as AuditableRequest;
  noted[AUDIT_DATA_ACCESS] = true;
  if (read) noted[AUDIT_READ] = read;
}
