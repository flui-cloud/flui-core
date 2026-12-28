import { validate, type FluiValidationResult } from '@flui-cloud/spec';

const NOT_RUN = {
  path: '/init',
  message:
    'its steps run only in a temporary instance of a stack, or in a permanent copy while it is made with real data. Here none of them is run.',
};

/**
 * The bundled package does not know `init` yet, and the server checks its
 * steps. Goes when the CLI moves to the release of the package that has it.
 */
export function validateManifest(parsed: unknown): FluiValidationResult {
  const { init, ...rest } = (parsed ?? {}) as { init?: unknown; kind?: string };
  if (init === undefined || rest.kind !== 'Application') {
    return validate(parsed);
  }
  const result = validate(rest);
  if (!result.valid) return result;
  if (!Array.isArray(init) || !init.length) {
    const errors = [{ path: '/init', message: 'has to be a list of steps' }];
    return { valid: false, manifest: null, errors, warnings: [] };
  }
  return { ...result, warnings: [...result.warnings, NOT_RUN] };
}
