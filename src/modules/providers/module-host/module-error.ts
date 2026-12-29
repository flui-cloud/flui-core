import { ModuleError, ModuleErrorCode } from './contract.generated';

/**
 * Two are this side's own. `module_ended`: the process went away without an
 * answer, so what it was doing may have happened. `module_unusable`: it never
 * ran, or it is not the module it should be.
 */
export type ModuleFailureCode =
  | ModuleErrorCode
  | 'module_ended'
  | 'module_unusable';

export class ModuleCallError extends Error {
  readonly code: ModuleFailureCode;
  readonly retryable: boolean;
  readonly retryAfterMs: number;
  readonly details?: ModuleError;

  constructor(
    failure: Pick<ModuleError, 'message'> & {
      code: ModuleFailureCode;
      retryable?: boolean;
      retryAfterMs?: number;
    },
    details?: ModuleError,
  ) {
    super(failure.message);
    this.name = 'ModuleCallError';
    this.code = failure.code;
    this.retryable = failure.retryable ?? false;
    this.retryAfterMs = failure.retryAfterMs ?? 0;
    this.details = details;
  }

  static from(error: ModuleError): ModuleCallError {
    return new ModuleCallError(error, error);
  }

  static ended(provider: string): ModuleCallError {
    return new ModuleCallError({
      code: 'module_ended',
      message: `The ${provider} module ended without an answer.`,
      retryable: true,
    });
  }

  static unusable(provider: string): ModuleCallError {
    return new ModuleCallError({
      code: 'module_unusable',
      message: `The ${provider} module cannot be used on this computer. Install it again.`,
    });
  }
}
