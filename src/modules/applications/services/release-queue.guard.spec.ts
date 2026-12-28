import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const SRC = join(__dirname, '..', '..', '..');

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return sources(full);
    return entry.endsWith('.ts') && !entry.endsWith('.spec.ts') ? [full] : [];
  });
}

const files = sources(SRC).map((path) => ({
  path: relative(SRC, path),
  text: readFileSync(path, 'utf8'),
}));

const SERVICE = 'modules/applications/services/application-deploy.service.ts';
const WORKER =
  'modules/applications/processors/application-deploy.processor.ts';

const QUOTED = (name: string) => new RegExp(`['"\`]${name}['"\`]`, 'g');
const JOB = QUOTED('deploy-application');
const QUEUE = QUOTED('application-deploy');

/** Every `.add(` of a file, with what it is called on and its first argument. */
function additions(text: string) {
  return [...text.matchAll(/([\w$\])]+)\s*[?!]?\.\s*add\(\s*([^,)]*)/g)].map(
    ([, on, first]) => ({ on, first: first.trim() }),
  );
}

/** What puts a job on the queue without naming it for all to see. */
function hidden(text: string): string[] {
  const sets = new Set(
    [
      ...text.matchAll(
        /(\w+)\s*(?::[^=;\n]+)?=\s*(?:[^;\n]*\?\?\s*)?new Set\b/g,
      ),
    ].map((m) => m[1]),
  );
  return additions(text)
    .filter(({ on }) => !sets.has(on))
    .map(({ first }) => first)
    .filter((first) => !/^(['"`])[a-z-]+\1$/.test(first));
}

/**
 * Immediate scaling is the one declared exception: it changes how many copies
 * run without releasing anything, and it never touches this queue.
 */
describe('releases are queued in one place', () => {
  it('names the job only where it is queued and where it is worked', () => {
    const naming = files.filter((f) => f.text.match(JOB));
    expect(naming.map((f) => f.path).sort()).toEqual([WORKER, SERVICE].sort());
  });

  it('queues it once, inside the method every release goes through', () => {
    const text = files.find((f) => f.path === SERVICE)!.text;
    expect(text.match(JOB)).toHaveLength(1);
    const method = text.slice(text.indexOf('private async enqueueRelease('));
    expect(method.slice(0, method.indexOf('\n  }\n')).match(JOB)).toHaveLength(
      1,
    );
  });

  it('lets no file that knows the queue add a job whose name it does not spell out', () => {
    const unnamed = files
      .filter((f) => f.text.match(QUEUE))
      .flatMap((f) => hidden(f.text).map((name) => `${f.path}: ${name}`));
    expect(unnamed).toEqual([]);
  });

  it.each([
    'await this.deploys.add(JOB_NAME, data)',
    'await queue.add(\n  names.deploy,\n  data,\n)',
    'await this.queueOf(app)\n  .add(name, data)',
    'await this.jobs?.add({ job: 1 })',
    'await this.jobs.add(`${kind}-application`, data)',
  ])('would notice %j', (code) => {
    expect(hidden(code)).toHaveLength(1);
  });

  it('knows a job name in any kind of quotes, and a set from a queue', () => {
    expect(hidden('const seen = new Set<string>(); seen.add(id);')).toEqual([]);
    expect(
      hidden('// two: kept\nconst a = m.get(k) ?? new Set(); a.add(id);'),
    ).toEqual([]);
    for (const quote of [`'`, `"`, '`']) {
      expect(`${quote}deploy-application${quote}`.match(JOB)).toHaveLength(1);
      expect(hidden(`q.add(${quote}delete-application${quote}, x)`)).toEqual(
        [],
      );
    }
  });
});
