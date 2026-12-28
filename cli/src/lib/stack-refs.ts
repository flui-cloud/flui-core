import {
  ComponentInput,
  SharedInput,
  Stack,
  StackClient,
  StackComponent,
} from './stack-client';

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** A stack by id, short name or name. A saved one wins over a lone application called the same. */
export function findStack(stacks: Stack[], ref: string): Stack {
  const named = [...stacks].sort((a, b) => Number(b.saved) - Number(a.saved));
  const found =
    named.find((s) => s.id === ref) ??
    named.find((s) => same(s.slug, ref)) ??
    named.find((s) => same(s.name, ref));
  if (found) return found;
  throw new Error(
    `No stack "${ref}" in this project. See them with: flui stack list`,
  );
}

/** The one a command changes: a lone application is not a stack until somebody saves one. */
export function findSavedStack(stacks: Stack[], ref: string): Stack {
  const stack = findStack(stacks, ref);
  if (stack.saved) return stack;
  throw new Error(
    `"${stack.name}" is not saved as a stack. Create one with: flui stack create "${stack.name}" --app ${stack.components[0].applications[0].slug}`,
  );
}

/** A component by the name it has in the stack, or by one of its applications. */
export function findComponent(
  components: StackComponent[],
  ref: string,
): StackComponent | undefined {
  const by = (test: (c: StackComponent) => boolean) => {
    const found = components.filter(test);
    if (found.length > 1) {
      throw new Error(
        `"${ref}" is the name of more than one application. Use the short name: ${found
          .flatMap((c) => c.applications.map((a) => a.slug))
          .join(', ')}`,
      );
    }
    return found[0];
  };
  const exact = by((c) =>
    c.applications.some((a) => a.id === ref || same(a.slug, ref)),
  );
  if (exact) return exact;
  const application = by((c) => c.applications.some((a) => same(a.name, ref)));
  const other = components.find((c) => same(c.name, ref) && c !== application);
  if (application && other) {
    throw new Error(
      `"${ref}" is an application and also what the stack calls another one. Use the short name: ${[
        application,
        other,
      ]
        .flatMap((c) => c.applications.map((a) => a.slug))
        .join(', ')}`,
    );
  }
  return application ?? by((c) => same(c.name, ref));
}

/** An application anywhere in the project, by id, short name or name. */
export function findApplicationId(stacks: Stack[], ref: string): string {
  const component = findComponent(
    stacks.flatMap((s) => s.components),
    ref,
  );
  if (!component) {
    throw new Error(
      `No application "${ref}" in this project. See them with: flui stack list`,
    );
  }
  const exact = component.applications.find(
    (a) => a.id === ref || same(a.slug, ref) || same(a.name, ref),
  );
  return (exact ?? component.applications[0]).id;
}

/** `web` or `web=front`: an application, and what the stack calls it. */
export function componentInput(stacks: Stack[], flag: string): ComponentInput {
  const [ref, name] = split(flag);
  return {
    applicationId: findApplicationId(stacks, ref),
    ...(name ? { name } : {}),
  };
}

export interface SharedFlags {
  shared?: string[];
  'shared-address'?: string[];
  ask?: string[];
}

/**
 * The shared dependencies the flags describe, added to those already there: one
 * of the same name is replaced. An application of another project is written
 * `project/application`.
 */
export async function sharedInputs(
  client: StackClient,
  stacks: Stack[],
  flags: SharedFlags,
  current: SharedInput[] = [],
): Promise<SharedInput[]> {
  const all = new Map(current.map((d) => [d.name, d]));
  for (const flag of flags.shared ?? []) {
    const [name, ref] = named(flag, '--shared', 'mail=mailpit');
    const slash = ref.indexOf('/');
    const from =
      slash < 0
        ? stacks
        : await client.list((await client.project(ref.slice(0, slash))).id);
    all.set(name, {
      name,
      applicationId: findApplicationId(from, ref.slice(slash + 1)),
    });
  }
  for (const flag of flags['shared-address'] ?? []) {
    const [name, address] = named(
      flag,
      '--shared-address',
      'cdn=https://cdn.example.com',
    );
    all.set(name, { name, address });
  }
  for (const name of flags.ask ?? []) {
    const dependency = all.get(name);
    if (!dependency) {
      throw new Error(`--ask ${name}: the stack shares nothing called that.`);
    }
    all.set(name, { ...dependency, onCopy: 'ask' });
  }
  return [...all.values()];
}

function split(flag: string): [string, string] {
  const at = flag.indexOf('=');
  return at < 0 ? [flag, ''] : [flag.slice(0, at), flag.slice(at + 1)];
}

function named(flag: string, option: string, example: string) {
  const [name, value] = split(flag);
  if (!name || !value) {
    throw new Error(`${option} takes a name and a value: ${option} ${example}`);
  }
  return [name, value];
}
