import { spawnSync } from 'node:child_process';
import {
  DEFINERS_OF_DATABASE,
  DUMPS_ITS_OWN,
  KEEP_RIGHTS,
} from '../../../backups/services/logical-dump-mariadb.util';
import { COPIED_DEFINERS } from './copied-definers.core';

/** What the scripts do with what a server answers; `copied-definers.mariadb.spec` asks real ones. */
const hex = (text: string) =>
  Buffer.from(text, 'utf8').toString('hex').toUpperCase();
const who = (name: string, host = '%') => `${hex(name)}|${hex(host)}`;

/** A server that says who it has and who its things need, and writes down what it is told. */
const SERVER = String.raw`set -euo pipefail
refuse() { echo "FLUI_COPY_REFUSED=$1"; exit 4; }
tell() {
  if [ "$#" -eq 0 ]; then sed 's/^/TOLD /' >&2; [ -z "$DENIES" ]; return; fi
  case "$2" in
    *GROUP_CONCAT\(\'*) grep -o "x'[0-9A-F]*' AS u" <<< "$2" | tr -d "x'" | sed 's/ AS u//' | tr '\n' ' ' ;;
    *"FROM mysql.user"*|*"CURRENT_USER()"*) printf '%s\n' "$HAS" ;;
    *) printf '%s\n' "$NEEDS" ;;
  esac
}
`;

function bash(script: string, env: Record<string, string> = {}, input = '') {
  const { status, stdout, stderr } = spawnSync(
    'bash',
    ['-c', SERVER + script],
    {
      input,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        FLUI_TO_USER: 'root',
        HAS: who('root'),
        NEEDS: '',
        DENIES: '',
        RIGHTS: '',
        ...env,
      } as NodeJS.ProcessEnv,
    },
  );
  const told = stderr.split('\n').filter((line) => line.startsWith('TOLD '));
  return { status, stdout, stderr, told: told.join('\n') };
}

describe('the accounts the things of a MariaDB run as, in a copy', () => {
  const copied = (env: Record<string, string>) =>
    bash(`${COPIED_DEFINERS}\ntake_definers shop\nsettle_definers`, env);

  it('makes who is not there, closed, with what they may do in this database alone', () => {
    const { status, told, stdout } = copied({
      RIGHTS: [
        `is|${who('jobs')}`,
        `db|${who('jobs')}|EXECUTE, SELECT`,
        `table|${who('jobs')}|INSERT|${hex('t')}`,
        `column|${who('jobs')}|UPDATE|${hex('t')}|${hex('n')}`,
        `routine|${who('jobs')}|EXECUTE|${hex('p')}|FUNCTION`,
        `is|${who('reader', '')}`,
      ].join('\n'),
      NEEDS: '',
    });
    expect(status).toBe(0);
    expect(stdout.trim()).toBe(`FLUI_COPY_CLOSED=${hex('jobs')}`);
    expect(told).toMatch(
      new RegExp(`CREATE USER '.*x'${hex('jobs')}'.*ACCOUNT LOCK`),
    );
    expect(told).toContain("'CREATE ROLE '");
    expect(told).toMatch(/GRANT EXECUTE, SELECT ON '.*DATABASE\(\).*'\.\*'/);
    for (const given of ['INSERT ON', 'UPDATE (', 'EXECUTE ON FUNCTION']) {
      expect(told).toContain(`'GRANT ${given}`);
    }
  });

  it('leaves who is there already as they are', () => {
    const { status, told } = copied({
      HAS: `${who('root')}\n${who('known')}`,
      RIGHTS: `is|${who('known')}\ndb|${who('known')}|SELECT`,
      NEEDS: who('known'),
    });
    expect(status).toBe(0);
    expect(told).toBe('');
  });

  it.each([
    `is|${who('x')}'; DROP DATABASE shop; -- |25`,
    `db|${who('jobs')}|SELECT ON *.* TO evil`,
    `db|${who('jobs')}|ALL PRIVILEGES ON x.y`,
    `routine|${who('jobs')}|EXECUTE|41|FUNCTION x TO y; --`,
    `super|${who('jobs')}`,
  ])('makes nothing of what is not of a list of rights: %s', (line) => {
    const { told } = copied({ RIGHTS: `is|${who('jobs')}\n${line}` });
    expect(told.match(/EXECUTE IMMEDIATE/g)).toHaveLength(1);
    expect(told).not.toMatch(/evil|DROP|x\.y|TO y/);
  });

  it('says before it starts that only root can make them', () => {
    const ran = copied({
      FLUI_TO_USER: 'demo',
      HAS: who('demo'),
      RIGHTS: `is|${who('jobs')}`,
    });
    expect(ran.status).toBe(4);
    expect(ran.stdout).toContain(`FLUI_COPY_REFUSED=definers ${hex('jobs')}`);
    expect(ran.told).toBe('');
  });

  it('ends when they cannot be made', () => {
    const ran = copied({ RIGHTS: `is|${who('jobs')}`, DENIES: 'yes' });
    expect(ran.status).toBe(4);
    expect(ran.stdout).toContain('FLUI_COPY_REFUSED=accounts');
  });

  it('is well without who was not there in the original either, or cannot be told, and names them', () => {
    const { status, stdout } = copied({
      RIGHTS: `gone|${who('left')}`,
      NEEDS: [who('left'), who('unknown'), who('root')].join('\n'),
    });
    expect(status).toBe(0);
    expect(stdout).toMatch(new RegExp(`^FLUI_COPY_GONE=${hex('left')}`, 'm'));
    expect(stdout).toMatch(
      new RegExp(`^FLUI_COPY_UNKNOWN=${hex('unknown')}`, 'm'),
    );
  });

  it('is not well without who was there in the original', () => {
    const { status, stdout } = copied({
      RIGHTS: `is|${who('jobs')}`,
      NEEDS: who('jobs'),
    });
    expect(status).toBe(4);
    expect(stdout).toContain(`FLUI_COPY_REFUSED=accounts ${hex('jobs')}`);
  });

  it('names who may do less in it, once they are of the copy', () => {
    const { stdout } = bash(
      `${COPIED_DEFINERS}\ntake_definers shop\nHAS="$HAS"$'\\n'"$NEEDS"\nsettle_definers`,
      {
        RIGHTS: `is|${who('boss')}\nless|${who('boss')}`,
        NEEDS: who('boss'),
      },
    );
    expect(stdout).toContain(`FLUI_COPY_LESS=${hex('boss')}`);
  });
});

describe('whose the things of the applications are, in a copy', () => {
  const renamed = (dump: string, was: string, is: string) =>
    bash(
      `${COPIED_DEFINERS}\nrenames "$WAS"; renamed`,
      { WAS: was, FLUI_TO_APP: is },
      dump,
    ).stdout;
  const definer = (name: string, host = '%') =>
    `DEFINER=\`${name}\`@\`${host}\` `;

  it('is who the applications sign in as there, wherever a dump names them', () => {
    for (const start of [
      '/*!50013 ',
      '/*!50003 CREATE*/ /*!50017 ',
      '/*!50106 CREATE*/ /*!50117 ',
      'CREATE ',
    ]) {
      expect(renamed(`${start}${definer('shop')}x\n`, 'shop', 'demo')).toBe(
        `${start}${definer('demo')}x\n`,
      );
      // As a trigger and an event have it.
      const ends = (name: string) => `${start}${definer(name).trim()}*/ x\n`;
      expect(renamed(ends('shop'), 'shop', 'demo')).toBe(ends('demo'));
    }
  });

  it('is found as a routine written under ANSI_QUOTES has it, and is written as any other', () => {
    const quoted = (name: string) => `DEFINER="${name}"@"%"`;
    const line = (who: string) =>
      `CREATE ${who} PROCEDURE "p"() SELECT 1\n/*!50003 CREATE*/ /*!50017 ${who}*/ /*!50003 TRIGGER x\n`;
    const now = (name: string) => line(definer(name).trim());
    expect(renamed(line(quoted('shop')), 'shop', 'demo')).toBe(now('demo'));
    expect(renamed(line(quoted('a""b`c')), 'a"b`c', 'e"f')).toBe(now('e"f'));
    for (const other of ['shopper', 'SHOP', 'shop""']) {
      expect(renamed(line(quoted(other)), 'shop', 'demo')).toBe(
        line(quoted(other)),
      );
    }
  });

  it('leaves everybody else, and the data, as they are', () => {
    const dump = [
      `CREATE ${definer('shop', 'localhost')}PROCEDURE a() SELECT 1`,
      `CREATE ${definer('shopper')}PROCEDURE b() SELECT 1`,
      `CREATE ${definer('root', 'localhost')}PROCEDURE c() SELECT 1`,
      `INSERT INTO \`t\` VALUES ('CREATE ${definer('shop')}x');`,
      '',
    ].join('\n');
    expect(renamed(dump, 'shop', 'demo')).toBe(dump);
    expect(renamed(`CREATE ${definer('root')}x\n`, 'root', 'demo')).toContain(
      definer('root'),
    );
  });

  it('takes a name for what it is, whatever is in it', () => {
    const line = (name: string) => `CREATE ${definer(name)}x\n`;
    expect(renamed(line('a.b'), 'a.b', 'c&d\\1#')).toBe(line('c&d\\1#'));
    expect(renamed(line('aXb'), 'a.b', 'demo')).toBe(line('aXb'));
    expect(renamed(line('a``b'), 'a`b', 'e`f')).toBe(line('e``f'));
    expect(renamed(line('(a|b)[c]*$'), '(a|b)[c]*$', 'demo')).toBe(
      line('demo'),
    );
  });
});

describe('what of a MariaDB can be read', () => {
  const ASKS = `ask() { case "$1" in *CURRENT_USER*) echo "$ME_IS" ;; *routines*COUNT*|*COUNT*routines*|*COUNT*events*) echo 1 ;; *) printf '%s\\n' "$NEEDS" ;; esac; }`;
  const may = (env: Record<string, string>) =>
    bash(
      `${ASKS}\n${DEFINERS_OF_DATABASE}\n${DUMPS_ITS_OWN}\nmay_dump ask; echo "$EXTRA/$OTHERS"`,
      { EXTRA: 'all', ME_IS: who('shop'), ...env },
    ).stdout.trim();

  it('is all of it for root', () => {
    expect(may({ U: 'root', NEEDS: who('jobs') })).toBe('all/');
  });

  it('is also what runs as themselves for anybody else, and nothing when some of it runs as others', () => {
    expect(may({ U: 'shop', NEEDS: who('shop') })).toBe(
      '--triggers --routines --events/',
    );
    expect(may({ U: 'shop', NEEDS: `${who('jobs')}\n${who('shop')}` })).toBe(
      `--triggers/${who('jobs')}`,
    );
  });

  it.each([
    ['nobody but root may ask', 'shop', 'echo x'],
    ['the server does not answer', 'root', 'return 1'],
    ['it cannot be stored', 'root', 'echo x', 'false'],
  ])('does not fail a dump when %s', (_, user, answers, stores = 'cat') => {
    const { status, stdout } = bash(
      `RIGHTS_SQL=x\nask_rights() { ${answers}; }\n${KEEP_RIGHTS}\nkeep_rights ${stores}; echo well`,
      { U: user },
    );
    expect(status).toBe(0);
    expect(stdout).toBe('well\n');
  });
});
