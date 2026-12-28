import { publicApiBaseUrl } from '../../config/public-urls';

const START_SECONDS = 5;
const NO_ROOM_SECONDS = 60;

/** On the API's own address: the one of the instance has nothing that could answer. */
export function wakingUrl(
  endpointId: string,
  uri: string | undefined,
  noRoom: boolean,
  read = (key: string) => process.env[key],
): string {
  const query = new URLSearchParams({
    to: uri?.startsWith('/') ? uri : '/',
    ...(noRoom ? { why: 'room' } : {}),
  });
  return `${publicApiBaseUrl(read)}/authz/gateway/${endpointId}/waking?${query}`;
}

const escaped = (text: string): string =>
  text.replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ],
  );

/** `back` is an address of the instance, built by Flui and never taken from the request. */
export function wakingPage(
  back: string,
  noRoom: boolean,
): { html: string; headers: Record<string, string> } {
  const title = noRoom ? 'No room to start it now' : 'Waking up';
  const text = noRoom
    ? 'This temporary instance was asleep, and there is no room on its cluster to start it now. Its data is safe. This page tries again every minute.'
    : 'This temporary instance was asleep. It is starting, with the data it had. The page opens by itself as soon as it is ready.';
  const seconds = noRoom ? NO_ROOM_SECONDS : START_SECONDS;
  return {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy':
        "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      'Referrer-Policy': 'no-referrer',
      'X-Robots-Tag': 'noindex',
    },
    html: `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="${seconds};url=${escaped(back)}">
<title>${title}</title>
<style>
:root { color-scheme: light dark }
body { font: 16px/1.5 system-ui, sans-serif; display: grid; place-items: center; min-height: 100vh; margin: 0 }
main { max-width: 28rem; padding: 2rem }
h1 { font-size: 1.25rem; margin: 0 0 .5rem }
</style>
</head>
<body>
<main>
<h1>${title}</h1>
<p>${text}</p>
<p><a href="${escaped(back)}">Open it now</a></p>
</main>
</body>
</html>
`,
  };
}
