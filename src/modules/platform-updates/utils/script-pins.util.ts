/**
 * How a bootstrap script fixes an image it does not declare in a manifest:
 * a `sed` rewrite of an upstream manifest (`#ref#&@sha256:…#`), or the default
 * of an `*_IMAGE` variable a Helm chart receives (`X_IMAGE="${X_IMAGE:-ref@sha256:…}"`).
 */
const SCRIPT_PINS = [
  /#([a-z0-9./-]+:[A-Za-z0-9._-]+)#&@(sha256:[0-9a-f]{64})#/g,
  /_IMAGE="\$\{[A-Z0-9_]+:-([a-z0-9./-]+:[A-Za-z0-9._-]+)@(sha256:[0-9a-f]{64})\}"/g,
];

/** The images a bootstrap script or module fixes by digest, as `ref@sha256:…`. */
export function scriptPinnedImages(text: string): string[] {
  return SCRIPT_PINS.flatMap((pin) =>
    [...text.matchAll(pin)].map((m) => `${m[1]}@${m[2]}`),
  );
}
