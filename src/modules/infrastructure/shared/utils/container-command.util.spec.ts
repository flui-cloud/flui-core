import { asWritten } from './container-command.util';

/** As the cluster reads a command: `$$` is a dollar, and one before a name in brackets keeps it from being replaced. */
const atTheServer = (text: string) => text.replaceAll('$$', () => '$');

it.each(['kill -0 $$', 'echo "$$$A" $(id) $1', '$$$$', 'nothing'])(
  'reaches the shell of a container as it was written: %s',
  (script) => {
    expect(atTheServer(asWritten(script))).toBe(script);
  },
);
