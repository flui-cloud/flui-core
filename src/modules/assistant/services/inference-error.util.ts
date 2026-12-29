import { HttpException, HttpStatus } from '@nestjs/common';
import axios, { AxiosError } from 'axios';
import { describeError } from '../../shared/utils/error.util';

export type InferenceErrorCode =
  | 'rate_limit'
  | 'credit'
  | 'auth'
  | 'timeout'
  | 'upstream'
  | 'unavailable';

interface InferenceErrorResponse {
  message: string;
  error: 'InferenceError';
  code: InferenceErrorCode;
  retryAfter?: number;
}

/**
 * An upstream inference failure mapped to a clean, user-readable message and the right HTTP
 * status. Carries `code`/`retryAfter` so the chat UI can render a tidy banner (e.g. a
 * rate-limit countdown) instead of the raw provider body.
 */
export class InferenceProviderException extends HttpException {
  readonly code: InferenceErrorCode;
  readonly retryAfter?: number;

  constructor(response: InferenceErrorResponse, status: HttpStatus) {
    super(response, status);
    this.code = response.code;
    this.retryAfter = response.retryAfter;
  }
}

/** Retry-After is either delta-seconds or an HTTP date; normalise both to seconds-from-now. */
function parseRetryAfter(error: AxiosError): number | undefined {
  const raw = error.response?.headers?.['retry-after'];
  if (typeof raw !== 'string' || !raw.length) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return Math.max(0, Math.round(seconds));
  const when = Date.parse(raw);
  if (!Number.isNaN(when))
    return Math.max(0, Math.round((when - Date.now()) / 1000));
  return undefined;
}

interface Refusal {
  says: string;
  code: string;
}

/** Only what the provider says of itself: some repeat the person's own words elsewhere in the body. */
function refusalOf(error: AxiosError): Refusal {
  const body = error.response?.data;
  if (typeof body === 'string') return { says: body, code: '' };
  const outer = (body ?? {}) as Record<string, unknown>;
  const inner = (
    outer.error && typeof outer.error === 'object' ? outer.error : {}
  ) as Record<string, unknown>;
  const texts = (keys: string[]) =>
    [outer, inner]
      .flatMap((from) => keys.map((key) => from[key]))
      .filter((value): value is string => typeof value === 'string')
      .join(' ');
  return {
    says: `${texts(['message'])} ${typeof outer.error === 'string' ? outer.error : ''}`,
    code: texts(['code', 'type']),
  };
}

const EMPTY_CODES =
  /insufficient_(quota|balance|credits?|funds)|exceeded_current_quota/i;
const EMPTY_WORDS = [
  /insufficient (account )?(balance|quota|credit|fund)/i,
  /(out of|not enough|(doesn't|does not) have any) credits?\b/i,
  /credit balance is too low|used all available credits/i,
];
/** A limit that passes by itself, whatever else the message advises. */
const PASSES =
  /retry(ing)? (again )?(in|after) \d|try again in|per[- ](minute|second|day)/i;

/** Many providers refuse an empty account with the same 429 as too many requests. */
function outOfCredit(error: AxiosError): boolean {
  const status = error.response?.status;
  if (status === 402) return true;
  if (status !== 400 && status !== 403 && status !== 429) return false;
  const { says, code } = refusalOf(error);
  if (EMPTY_CODES.test(code)) return true;
  if (parseRetryAfter(error) !== undefined || PASSES.test(says)) return false;
  return EMPTY_WORDS.some((words) => words.test(says));
}

export function toInferenceError(error: unknown): InferenceProviderException {
  if (axios.isAxiosError(error)) {
    const status = error.response?.status;

    if (outOfCredit(error)) {
      return new InferenceProviderException(
        {
          message:
            'The AI provider says there is no credit left, or the quota is used up. Choose another model, or add credit with the provider.',
          error: 'InferenceError',
          code: 'credit',
        },
        HttpStatus.BAD_GATEWAY,
      );
    }

    if (status === 429) {
      const retryAfter = parseRetryAfter(error);
      const wait =
        retryAfter === undefined
          ? ' Please wait a moment and try again, or choose another model.'
          : ` Try again in about ${retryAfter}s.`;
      return new InferenceProviderException(
        {
          message: `The AI provider's rate limit was reached.${wait}`,
          error: 'InferenceError',
          code: 'rate_limit',
          retryAfter,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    if (status === 401 || status === 403) {
      return new InferenceProviderException(
        {
          message:
            'The AI provider rejected the inference credential. Check the connection’s API key.',
          error: 'InferenceError',
          code: 'auth',
        },
        HttpStatus.BAD_GATEWAY,
      );
    }

    if (error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT') {
      return new InferenceProviderException(
        {
          message:
            'The AI provider took too long to respond. Please try again.',
          error: 'InferenceError',
          code: 'timeout',
        },
        HttpStatus.GATEWAY_TIMEOUT,
      );
    }

    if (error.response?.status !== undefined) {
      // Any other status the provider returned (bad model, rejected tool schema,
      // unsupported parameter) is a real, actionable error — surface it verbatim
      // instead of an opaque "temporarily unavailable".
      return new InferenceProviderException(
        {
          message: describeError(error, 'Inference request failed'),
          error: 'InferenceError',
          code: 'upstream',
        },
        HttpStatus.BAD_GATEWAY,
      );
    }
  }

  return new InferenceProviderException(
    {
      message: 'The AI provider is temporarily unavailable. Please try again.',
      error: 'InferenceError',
      code: 'unavailable',
    },
    HttpStatus.SERVICE_UNAVAILABLE,
  );
}
