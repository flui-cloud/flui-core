/** Who a change touches: emails, or the ids a grant names them by. Empty when nobody holds it yet. */
type Listener = (principals: readonly string[]) => void;

const listeners = new Set<Listener>();

/** Run `listener` whenever a role binding or a group is written in this process. */
export function onAccessGrantsChanged(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Say that bindings or groups were just written, so remembered access is dropped. */
export function accessGrantsChanged(principals: readonly string[] = []): void {
  for (const listener of listeners) listener(principals);
}
