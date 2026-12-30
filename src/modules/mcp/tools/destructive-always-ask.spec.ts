import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import { ALL_TOOLS } from './tool-registry';
import { SCOPE_TIER } from '../constants/mcp-scopes';
import { ALWAYS_ASK_ACTIONS } from '../../action-cycle/action-cycle.core';

/**
 * Destructive tools are offered without an operator switch because every call
 * stops for a person. That holds only while each route they reach is declared
 * to the approval cycle and answered every time; a new destructive tool on an
 * undeclared route would delete without asking. This is what says so.
 */
/**
 * Asked the first time, and a person may then say always: what goes is a copy
 * made to be thrown away, and whoever runs previews has to clear up after them.
 */
const MAY_BE_GRANTED = new Set([
  'DELETE /projects/:projectId/stack-instances/:instanceId',
]);

const SRC = join(__dirname, '..', '..', '..');

function controllerSources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) controllerSources(path, out);
    else if (name.endsWith('.controller.ts'))
      out.push(readFileSync(path, 'utf8'));
  }
  return out;
}

const declared = controllerSources(SRC)
  .join('\n')
  .replace(/action:\s+/g, 'action: ');

const destructiveRoutes = ALL_TOOLS.filter(
  (t) => SCOPE_TIER[t.scope] === 'destructive',
).flatMap((t) => (t.routes ?? []).map((route) => [t.name, route] as const));

describe('every destructive tool stops for a person, every time', () => {
  it('has destructive tools to check', () => {
    expect(destructiveRoutes.length).toBeGreaterThan(5);
  });

  it.each(destructiveRoutes)(
    '%s: %s asks every time, unless it only removes a temporary copy',
    (_tool, route) => {
      expect(ALWAYS_ASK_ACTIONS.has(route)).toBe(!MAY_BE_GRANTED.has(route));
    },
  );

  it.each(destructiveRoutes)(
    '%s: %s is declared to the approval cycle',
    (_tool, route) => {
      expect(declared).toContain(`action: '${route}'`);
    },
  );

  it.each([...ALWAYS_ASK_ACTIONS])(
    '%s is declared to the approval cycle',
    (route) => {
      expect(declared).toContain(`action: '${route}'`);
    },
  );
});
