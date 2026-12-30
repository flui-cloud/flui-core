import * as ts from 'typescript';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const SRC = join(__dirname, '..', '..', '..');

const HTTP = new Set([
  'Get',
  'Post',
  'Put',
  'Patch',
  'Delete',
  'Head',
  'Options',
  'All',
  'Sse',
]);

/** One handler as its decorators declare it, read from the source. */
export interface RouteRecord {
  file: string;
  controller: string;
  method: string;
  path: string;
  handler: string;
  /** The literal decorator argument, e.g. `IAM_PERMISSION.APP_READ`. */
  permission?: string;
  appAction?: string;
  section?: string;
  guards: string[];
  isPublic: boolean;
  /** Carries `@ActionCycle`: an agent waits for a person here. */
  asks: boolean;
}

function controllerFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...controllerFiles(full));
    else if (entry.endsWith('.controller.ts') && !entry.endsWith('.spec.ts')) {
      out.push(full);
    }
  }
  return out;
}

function nameOf(d: ts.Decorator): string {
  const e = d.expression;
  if (ts.isCallExpression(e)) {
    const x = e.expression;
    return ts.isIdentifier(x) ? x.text : x.getText();
  }
  return ts.isIdentifier(e) ? e.text : e.getText();
}

function argsOf(d: ts.Decorator): string[] {
  const e = d.expression;
  return ts.isCallExpression(e) ? e.arguments.map((a) => a.getText()) : [];
}

export function literal(text: string | undefined): string {
  return (text ?? '').replace(/^['"`]|['"`]$/g, '');
}

export function collectRoutes(): RouteRecord[] {
  const routes: RouteRecord[] = [];
  for (const file of controllerFiles(join(SRC, 'modules'))) {
    const source = ts.createSourceFile(
      file,
      readFileSync(file, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    source.forEachChild((node) => {
      if (!ts.isClassDeclaration(node)) return;
      const classDecorators = ts.getDecorators(node) ?? [];
      const controller = classDecorators.find(
        (d) => nameOf(d) === 'Controller',
      );
      if (!controller) return;
      const base = literal(argsOf(controller)[0]);
      const pick = (decorators: readonly ts.Decorator[], want: string) =>
        decorators.find((d) => nameOf(d) === want);
      const classGuards = classDecorators
        .filter((d) => nameOf(d) === 'UseGuards')
        .flatMap((d) => argsOf(d));
      const classPermission = pick(classDecorators, 'RequirePermission');
      const classAction = pick(classDecorators, 'AppAction');
      const classSection = pick(classDecorators, 'RequireSection');
      const classPublic = classDecorators.some((d) => nameOf(d) === 'Public');

      for (const member of node.members) {
        if (!ts.isMethodDeclaration(member)) continue;
        const decorators = ts.getDecorators(member) ?? [];
        const verb = decorators.find((d) => HTTP.has(nameOf(d)));
        if (!verb) continue;
        const permission =
          pick(decorators, 'RequirePermission') ?? classPermission;
        const action = pick(decorators, 'AppAction') ?? classAction;
        const section = pick(decorators, 'RequireSection') ?? classSection;
        const path =
          ('/' + [base, literal(argsOf(verb)[0])].filter(Boolean).join('/'))
            .replace(/\/+/g, '/')
            .replace(/(.)\/$/, '$1') || '/';
        routes.push({
          file: file.slice(SRC.length + 1).replaceAll('\\', '/'),
          controller: node.name?.text ?? '?',
          method: nameOf(verb) === 'Sse' ? 'GET' : nameOf(verb).toUpperCase(),
          path,
          handler: ts.isIdentifier(member.name) ? member.name.text : '?',
          permission: permission ? argsOf(permission)[0] : undefined,
          appAction: action ? argsOf(action)[0] : undefined,
          section: section ? literal(argsOf(section)[0]) : undefined,
          guards: [
            ...classGuards,
            ...decorators
              .filter((d) => nameOf(d) === 'UseGuards')
              .flatMap((d) => argsOf(d)),
          ],
          isPublic:
            classPublic || decorators.some((d) => nameOf(d) === 'Public'),
          asks: decorators.some((d) => nameOf(d) === 'ActionCycle'),
        });
      }
    });
  }
  return routes;
}
