import { z } from 'zod';
import { OPERATION_KEY_MAX } from '../../action-cycle/commands/command.core';
import type { ToolDef } from './mcp-tool.util';

export const OPERATION_KEY_ARG = 'operationKey';

export const operationKeyShape = {
  [OPERATION_KEY_ARG]: z
    .string()
    .trim()
    .min(1)
    .max(OPERATION_KEY_MAX)
    .optional()
    .describe(
      'Optional: your own name for this one operation. The same key never does it twice.',
    ),
};

/**
 * Only a tool that lands on a single route behind an approval: elsewhere the
 * key would be ignored, or one key would name two operations.
 */
export function takesOperationKey(
  def: Pick<ToolDef, 'routes'>,
  approved: ReadonlySet<string>,
): boolean {
  const routes = def.routes ?? [];
  return routes.length === 1 && approved.has(routes[0]);
}

export function withoutOperationKey(args: unknown): unknown {
  if (!args || typeof args !== 'object') return args;
  const { [OPERATION_KEY_ARG]: _key, ...rest } = args as Record<
    string,
    unknown
  >;
  return rest;
}
