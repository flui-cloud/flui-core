/* eslint-disable sonarjs/regex-complexity --
   A form that is recognised is one expression, so what it lets through can be
   read in one place; the specs try each of them. */
import { CopyText, flatten } from './copy-text.core';

const LOCAL =
  /^(?:localhost|127(?:\.\d+){3}|0\.0\.0\.0|::1?|\[::1?\]|host\.docker\.internal|.*x0own0x.*)$/i;
/** Written as an address, and only a name: nothing connects to it. */
const VOCABULARY = /^(?:www\.w3\.org|json-schema\.org|schemas\.[a-z.]{1,60})$/i;
const URL_HOST =
  /[a-z][a-z0-9+.-]{0,30}:\/\/(?:[^\s/@'"]{0,4096}@)?(\[[0-9a-f:]{2,45}\]|[^\s/:?#'",]{1,255})/gi;
const LONGEST_HOST = 260;
const HOST_AND_PORT =
  /^((?:[a-z0-9-]+\.)+[a-z][a-z0-9-]+|\d{1,3}(?:\.\d{1,3}){3})(?::\d{1,5})?$/i;
const ADDRESS_NAME =
  /(?:HOST|HOSTNAME|URL|URI|ENDPOINT|ADDRESS|ADDR|SERVERS?|BROKERS?|DOMAIN|ORIGINS?|DSN)$/i;

/** Whether what a name is given is the address of something elsewhere. */
function isElsewhere(name: string, word: string): boolean {
  const host =
    word.length <= LONGEST_HOST ? HOST_AND_PORT.exec(word)?.[1] : null;
  return (
    !!host &&
    !LOCAL.test(host) &&
    (ADDRESS_NAME.test(name) || word !== host || /^\d/.test(host))
  );
}

const hostsOfUrls = (text: string): string[] =>
  [...text.matchAll(URL_HOST)]
    .map(([, host]) => host)
    .filter((host) => !VOCABULARY.test(host));

const leads = (host: string): boolean =>
  !LOCAL.test(host) && host.includes('.');

/** Whether a variable sends the copy to something that is neither in it nor on its own machine. */
export function pointsOutside(name: string, text: CopyText): boolean {
  const flat = flatten(text);
  const hosts = hostsOfUrls(flat);
  if (hosts.length) return hosts.some(leads);
  return flat.split(/[\s,;]+/).some((word) => isElsewhere(name, word));
}

const COMMENT = /^\s*(?:#|\/\/|;)/;
const LOGIN = /^[\w.+-]{1,64}@((?:[a-z0-9-]{1,63}\.){1,8}[a-z]{2,63})(:.*)?$/i;

/** The same for a command or a file, where an address stands among other words. */
export function writesOutside(text: CopyText): boolean {
  const flat = flatten(text)
    .split('\n')
    .filter((line) => !COMMENT.test(line))
    .join('\n');
  if (hostsOfUrls(flat).some(leads)) return true;
  const connects = /\b(?:ssh|scp|sftp|rsync)\b/.test(flat);
  const words = flat.split(/[\s"'`,;()[\]{}<>|=]+|:(?=\s|$)/).filter(Boolean);
  return words.some((word, i) => {
    const before = words[i - 1] ?? '';
    if (isElsewhere(before === '-h' ? 'host' : before, word)) return true;
    const login = word.length <= LONGEST_HOST ? LOGIN.exec(word) : null;
    return !!login && !LOCAL.test(login[1]) && (connects || !!login[2]);
  });
}
