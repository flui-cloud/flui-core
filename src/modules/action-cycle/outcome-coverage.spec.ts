import * as ts from 'typescript';
import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative } from 'path';
import { OUTCOME_KIND } from './commands/command-outcome.core';
import { OUTCOME_WATCHES } from './commands/outcome-watches.service';

/**
 * A command that runs after its approval reports what the route declared. One
 * that declares nothing, or names a route that is not its own, would be called
 * done the moment it was sent, so both are read here from the source.
 */
const SRC = join(__dirname, '..', '..');
const HTTP = new Set(['Get', 'Post', 'Put', 'Patch', 'Delete']);
const SHAPES = new Set(['read', 'operation', 'watch']);

interface Declared {
  where: string;
  action?: string;
  routes: string[];
  outcome?: ts.Expression;
  risks?: ts.Expression;
  /** It never waits for anybody, so nobody is told anything. */
  onlyLooks: boolean;
}

function controllers(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return controllers(full);
    return entry.endsWith('.controller.ts') ? [full] : [];
  });
}

function decorator(node: ts.Node, name: string): ts.CallExpression | undefined {
  if (!ts.canHaveDecorators(node)) return undefined;
  return ts
    .getDecorators(node)
    ?.map((d) => d.expression)
    .filter(ts.isCallExpression)
    .find((call) => call.expression.getText() === name);
}

const text = (node: ts.Node | undefined): string | undefined =>
  node && ts.isStringLiteralLike(node) ? node.text : undefined;

/** `@Controller()` and `@Get()` take a path, a list of paths, or an object holding one. */
function pathsOf(argument: ts.Expression | undefined): string[] {
  if (!argument) return [''];
  if (ts.isArrayLiteralExpression(argument)) {
    return argument.elements.flatMap(pathsOf);
  }
  if (ts.isObjectLiteralExpression(argument)) {
    return pathsOf(property(argument, 'path'));
  }
  return [text(argument) ?? `?${argument.getText()}`];
}

function property(
  object: ts.ObjectLiteralExpression,
  name: string,
): ts.Expression | undefined {
  const found = object.properties.find((p) => p.name?.getText() === name);
  return found && ts.isPropertyAssignment(found)
    ? found.initializer
    : undefined;
}

function declaredIn(file: string): Declared[] {
  const source = ts.createSourceFile(
    file,
    readFileSync(file, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  );
  const out: Declared[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isMethodDeclaration(node) && ts.isClassDeclaration(node.parent)) {
      const cycle = decorator(node, 'ActionCycle');
      const decl = cycle?.arguments[0];
      if (decl && ts.isObjectLiteralExpression(decl)) {
        const prefixes = pathsOf(
          decorator(node.parent, 'Controller')?.arguments[0],
        );
        const routes = [...HTTP].flatMap((verb) => {
          const call = decorator(node, verb);
          if (!call) return [];
          return prefixes.flatMap((prefix) =>
            pathsOf(call.arguments[0]).map(
              (path) =>
                `${verb.toUpperCase()} /${[prefix, path].join('/').split('/').filter(Boolean).join('/')}`,
            ),
          );
        });
        out.push({
          where: `${relative(SRC, file)} ${node.name.getText()}`,
          action: text(property(decl, 'action')),
          routes,
          outcome: property(decl, 'outcome'),
          risks: property(decl, 'risks'),
          onlyLooks: property(decl, 'dryRun')?.getText() === '() => true',
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

const declared = controllers(SRC).flatMap(declaredIn);

function problemWith(outcome: ts.Expression | undefined): string | undefined {
  if (!outcome) return 'declares no outcome';
  const kind = text(outcome);
  if (kind) {
    return (Object.values(OUTCOME_KIND) as string[]).includes(kind)
      ? undefined
      : `declares an unknown outcome: ${kind}`;
  }
  if (!ts.isObjectLiteralExpression(outcome)) {
    return `declares an outcome this test cannot read: ${outcome.getText()}`;
  }
  const [shape] = outcome.properties;
  const name = shape?.name?.getText() ?? '';
  if (outcome.properties.length !== 1 || !SHAPES.has(name)) {
    return `declares an unknown outcome: ${outcome.getText()}`;
  }
  const watch = text(property(outcome, 'watch'));
  return name === 'watch' && !(watch && watch in OUTCOME_WATCHES)
    ? `names a watch that does not exist: ${watch}`
    : undefined;
}

describe('every action an agent asks for says how it ends', () => {
  it('finds the declarations', () => {
    const inSource = controllers(SRC).reduce(
      (n, file) =>
        n +
        (readFileSync(file, 'utf8').match(/^\s*@ActionCycle\(/gm) ?? []).length,
      0,
    );
    expect(declared.length).toBeGreaterThan(80);
    expect(declared).toHaveLength(inSource);
  });

  it('declares an outcome Flui knows how to look at', () => {
    expect(
      declared.flatMap(({ where, outcome }) => {
        const problem = problemWith(outcome);
        return problem ? [`${where} ${problem}`] : [];
      }),
    ).toEqual([]);
  });

  it('declares its risks when it is about stacks, so that they are shown and not guessed from its arguments', () => {
    const about = declared.filter(
      ({ where, action, onlyLooks }) =>
        !onlyLooks &&
        (where.startsWith('modules/stacks/') ||
          /\/(stacks?|stack-instance[a-z-]*)(\/|$)|\/promote\//.test(action)),
    );
    expect(about.length).toBeGreaterThan(25);
    expect(about.flatMap((d) => (d.risks ? [] : [d.where]))).toEqual([]);
  });

  it('names the route it is written on', () => {
    expect(
      declared
        .filter(({ action, routes }) => !action || !routes.includes(action))
        .map(
          ({ where, action, routes }) =>
            `${where} says ${action}, answers ${routes.join(', ')}`,
        ),
    ).toEqual([]);
  });

  it('names each route once', () => {
    const actions = declared.map(({ action }) => action);
    expect(actions.filter((a, i) => actions.indexOf(a) !== i)).toEqual([]);
  });
});
