import {
  CHECK_HINT,
  Json,
  SERVER_INFO_KEY,
  TargetError,
  isRecord,
} from './mcp-types';

const MODERN_ONLY_FIELDS = ['resultType', 'ttlMs', 'cacheScope'];

export function toolText(text: string, isError: boolean): Json {
  return {
    content: [{ type: 'text', text }],
    ...(isError ? { isError: true } : {}),
  };
}

export function failure(error: TargetError): Json {
  const fix = error.fix ? `\nFix: ${error.fix}` : '';
  return toolText(`${error.problem}${fix}\n${CHECK_HINT}`, true);
}

function waitingForPerson(result: Json): Json {
  const asks: string[] = [];
  const requests = isRecord(result.inputRequests) ? result.inputRequests : {};
  for (const request of Object.values(requests)) {
    const params =
      isRecord(request) && isRecord(request.params) ? request.params : {};
    const line = [params.message, params.url].filter(
      (v) => typeof v === 'string',
    );
    if (line.length) asks.push(`- ${line.join(' ')}`);
  }
  return toolText(
    [
      'This call is waiting for input from a person, which this connection cannot collect.',
      ...(asks.length ? ['What it asks:', ...asks] : []),
      'Tell the person, and do not retry the call unchanged.',
    ].join('\n'),
    false,
  );
}

export function finishResult(result: Json, modern: boolean): Json {
  if (modern) return { resultType: 'complete', ...result };
  const legacy =
    result.resultType === 'input_required'
      ? waitingForPerson(result)
      : { ...result };
  for (const field of MODERN_ONLY_FIELDS) delete legacy[field];
  if (isRecord(legacy._meta)) {
    const meta = { ...legacy._meta };
    delete meta[SERVER_INFO_KEY];
    if (Object.keys(meta).length) legacy._meta = meta;
    else delete legacy._meta;
  }
  return legacy;
}
