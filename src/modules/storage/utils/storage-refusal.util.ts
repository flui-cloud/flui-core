import { errorText } from '../../shared/utils/error.util';

/**
 * Why a storage did not open. The check of a bucket is answered without a body,
 * so the library has no words for it and only the status says what is wrong.
 */
export function storageRefusal(error: unknown, bucket: string): string {
  const { name, message, $metadata } = (error ?? {}) as {
    name?: string;
    message?: string;
    $metadata?: { httpStatusCode?: number };
  };
  const wordless = !message || message === 'UnknownError' || message === name;
  if (!wordless) return errorText(error);
  switch ($metadata?.httpStatusCode) {
    case 401:
    case 403:
      return 'the storage refused these keys. If you have just made them, they can take a few minutes to work';
    case 404:
      return `there is no bucket ${bucket} at this address`;
    case 301:
    case 307:
      return `the bucket ${bucket} is in another region`;
    default:
      return $metadata?.httpStatusCode
        ? `the storage answered ${$metadata.httpStatusCode}`
        : errorText(error);
  }
}
