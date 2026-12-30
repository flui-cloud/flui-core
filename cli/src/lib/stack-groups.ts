import type { AppGroup } from './services/cli-app.service';

/** What to say when somebody asks to delete an application and names a stack. */
export function stackIsNoApplication(stack: AppGroup): string {
  return (
    `"${stack.name}" is a stack, not an application, and nothing was deleted. ` +
    `Delete its applications one at a time: ${stack.components.map((c) => c.slug).join(', ')}. ` +
    `To drop only the group and keep them running: flui stack dissolve ${stack.slug}`
  );
}
