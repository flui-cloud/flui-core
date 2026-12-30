import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load } from 'js-yaml';
import {
  CHECK_FORK_IMAGE,
  forkImageTag,
  forkWorkflow,
  forkWorkflowFileName,
} from './fork-workflow.core';
import { previewWorkflowFileName } from './preview-workflow.core';

const COMMIT = 'a'.repeat(40);
const yaml = forkWorkflow({
  appSlug: 'shop-web',
  repositoryId: '4242',
  imageName: 'registry.example.test/apps/x-previews',
  registryHost: 'registry.example.test',
  dockerfile: 'web/Dockerfile',
  context: 'web',
  buildArgs: { NODE_ENV: 'production' },
});
const file = load(yaml) as any;
const { build, publish } = file.jobs;
const scriptOf = (job: any, name: string) =>
  job.steps.find((s: any) => s.name === name).run as string;

describe('the workflow of forks', () => {
  it('runs their code with a token that only reads, no secret and no cache', () => {
    expect(Object.keys(file.on)).toEqual(['pull_request', 'workflow_dispatch']);
    expect(yaml).not.toContain('pull_request_target');
    expect(file.permissions).toEqual({});
    expect(build.permissions).toEqual({ contents: 'read' });
    const text = JSON.stringify(build);
    expect(text).not.toMatch(/secrets\.|github\.token|GITHUB_TOKEN|cache/);
    expect(build.if).toContain("github.event_name == 'pull_request'");
    expect(build.if).toContain('head.repo.id != ');
    expect(build['runs-on']).toBe('ubuntu-latest');
  });

  it('publishes apart, without a checkout, a build or a cache', () => {
    expect(publish.permissions).toEqual({ actions: 'read' });
    expect(publish.needs).toBeUndefined();
    expect(publish.if).toContain("github.event_name == 'workflow_dispatch'");
    expect(publish.steps.every((s: any) => !s.uses)).toBe(true);
    // The login is for the last step alone, after the file was checked.
    const withLogin = publish.steps.filter((s: any) =>
      JSON.stringify(s).includes('secrets.'),
    );
    expect(withLogin).toEqual([publish.steps.at(-1)]);
    // Nothing GitHub fills in is ever part of a script.
    for (const { run } of publish.steps) expect(run).not.toContain('${{');
  });

  it('shares neither file nor image name with the previews of the repository', () => {
    expect(forkWorkflowFileName('shop')).not.toBe(
      previewWorkflowFileName('shop'),
    );
    expect(forkWorkflowFileName('shop')).not.toBe(
      previewWorkflowFileName('shop-forks'),
    );
    expect(forkImageTag(7, COMMIT)).toBe(`fork-7-${COMMIT}`);
  });

  it.each([
    ['COMMIT', 'main'],
    ['PULL_REQUEST', '7;id'],
    ['PULL_REQUEST', ''],
    ['ARTIFACT', '../1'],
    ['ARTIFACT', '1\n2'],
  ])('publishes nothing with a %s of %p', (name, value) => {
    const run = (env: Record<string, string>) =>
      spawnSync('bash', ['-c', scriptOf(publish, 'Check what to publish')], {
        env: {
          PATH: process.env.PATH,
          COMMIT,
          PULL_REQUEST: '7',
          ARTIFACT: '99',
          ...env,
        },
      }).status;
    expect(run({})).toBe(0);
    expect(run({ [name]: value })).toBe(1);
  });
});

/** What a pull request may leave behind, written by a script of the test. */
const MAKE = `
import io, json, os, sys, tarfile, zipfile, gzip
kind, out = sys.argv[1], sys.argv[2]

def tar(entries):
    data = io.BytesIO()
    with tarfile.open(fileobj=data, mode="w", format=tarfile.PAX_FORMAT) as t:
        for name, body, more in entries:
            m = tarfile.TarInfo(name)
            m.size = len(body)
            for k, v in more.items(): setattr(m, k, v)
            t.addfile(m, io.BytesIO(body) if m.isreg() else None)
    return data.getvalue()

def head(name, size, kind=b"0"):
    m = tarfile.TarInfo(name)
    m.size, m.type = size, kind
    return m.tobuf(tarfile.USTAR_FORMAT)
pad = lambda b: b + bytes(-len(b) % 512)
def said(kind, more):
    data = b""
    for k, v in more.items():
        line = (" %s=%s\\n" % (k, v)).encode()
        n = len(line)
        while len(str(n)) + len(line) != n: n = len(str(n)) + len(line)
        data += str(n).encode() + line
    return head("pax", len(data), kind) + pad(data)
bomb = (said(b"x", {"GNU.sparse.major": "1", "GNU.sparse.minor": "0", "GNU.sparse.name": "bomb", "GNU.sparse.realsize": str(1 << 43)})
        + head("bomb", 1024) + pad(b"1\\n0\\n1\\n") + pad(b"x"))

plain = [("app/main", b"x" * 1000, {}), ("app/link", b"", {"type": tarfile.SYMTYPE, "linkname": "/etc/passwd"})]
layer = tar(plain)
if kind == "sparse":
    layer = tar([("big", b"x", {"pax_headers": {"GNU.sparse.size": str(1 << 50), "GNU.sparse.map": "0,1"}})])
if kind == "many": layer = tar([("f%d" % i, b"", {}) for i in range(60)])
if kind == "large": layer = tar([("f", b"x" * 40000, {})])
if kind == "broken": layer = tar(plain)[:2048] + b"y" * 512 + bytes(1024)
# What one program skips as the content of a file, another reads as more files.
hidden = head("app/pad", len(bomb)) + bomb + bytes(1024)
if kind == "global": layer = said(b"g", {"size": "0"}) + said(b"x", {"comment": "a"}) + hidden
if kind == "sized": layer = said(b"x", {"size": "0"}) + hidden
if kind == "folder": layer = head("app/pad/", len(bomb), b"\\0") + bomb + bytes(1024)
if kind == "linked": layer = head("app/pad", len(bomb), b"1") + bomb + bytes(1024)
if kind == "after": layer = tar(plain) + bomb
if kind == "zstd": layer = b"\\x50\\x2a\\x4d\\x18" + layer
if kind == "gzip": layer = gzip.compress(layer)
layers = ["blobs/a"] * (30 if kind == "repeated" else 1)
if kind == "missing": layers = ["blobs/b"]
manifest = {"Config": "blobs/c", "RepoTags": ["evil/../../x:latest"], "Layers": layers}
if kind == "case": manifest["layers"] = ["blobs/e"] * 4
files = [("blobs", b"", {"type": tarfile.DIRTYPE}), ("blobs/a", layer, {}), ("blobs/e", bytes(1024), {}), ("blobs/c", b'{"config": {}}', {}),
         ("manifest.json", json.dumps([manifest] * (2 if kind == "two" else 1)).encode(), {})]
if kind == "link": files.append(("blobs/l", b"", {"type": tarfile.SYMTYPE, "linkname": "/etc/passwd"}))
if kind == "device": files.append(("blobs/d", b"", {"type": tarfile.CHRTYPE}))
if kind == "twice": files.append(("manifest.json", b"[]", {}))
if kind == "path": files.append(("blobs/../manifest.json", b"[]", {}))
image = tar(files)
if kind == "outer": image = said(b"g", {"size": "0"}) + image
if kind == "packed": image = gzip.compress(image)
if kind == "script": image = b"#!/bin/sh\\ntouch ran\\n"
with zipfile.ZipFile(out, "w", zipfile.ZIP_BZIP2 if kind == "bzip" else zipfile.ZIP_DEFLATED) as z:
    z.writestr("../../escaped" if kind == "escapes" else "image.tar", image)
    if kind == "files": z.writestr("more", b"x")
`;

describe('what a fork leaves', () => {
  const dir = mkdtempSync(join(tmpdir(), 'flui-fork-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'make.py'), MAKE);
  writeFileSync(join(dir, 'check.py'), CHECK_FORK_IMAGE);

  const check = (kind: string, most = 200_000) => {
    const archive = join(dir, `${kind}.zip`);
    const image = join(dir, `${kind}.tar`);
    const made = spawnSync('python3', [
      '-I',
      join(dir, 'make.py'),
      kind,
      archive,
    ]);
    if (made.status) throw new Error(made.stderr.toString());
    const { status, stdout, stderr } = spawnSync(
      'python3',
      ['-I', join(dir, 'check.py')],
      {
        cwd: dir,
        env: {
          PATH: process.env.PATH,
          ARCHIVE: archive,
          IMAGE: image,
          MOST_BYTES: String(most),
          MOST_FILES: '50',
        },
      },
    );
    return { status, said: `${stdout}${stderr}`, image };
  };

  /** What a program that publishes it finds in it. */
  const inside = (image: string) =>
    JSON.parse(
      spawnSync('python3', [
        '-I',
        '-c',
        'import json,sys,tarfile; t=tarfile.open(sys.argv[1],"r:"); print(json.dumps([t.getnames(), json.load(t.extractfile("manifest.json"))]))',
        image,
      ]).stdout.toString(),
    );

  it.each(['good', 'escapes', 'path', 'case', 'link', 'device'])(
    'is written again with names and a list of ours, for one that is %s',
    (kind) => {
      const { status, said, image } = check(kind);
      expect([said, status]).toEqual(['', 0]);
      expect(inside(image)).toEqual([
        ['0.tar', 'config.json', 'manifest.json'],
        [{ Config: 'config.json', RepoTags: null, Layers: ['0.tar'] }],
      ]);
      expect(existsSync(`${image}.taken`)).toBe(false);
      expect(existsSync(join(dir, '../../escaped'))).toBe(false);
    },
  );

  it('keeps a layer once however often it is used', () => {
    const { image } = check('repeated', 400_000);
    const [names, [{ Layers }]] = inside(image);
    expect(names).toHaveLength(3);
    expect(Layers).toEqual(Array(30).fill('0.tar'));
  });

  it.each([
    ['files', 'not one file'],
    ['bzip', 'packed in another way'],
    ['twice', 'names a file twice'],
    ['gzip', 'compressed layer'],
    ['zstd', 'compressed layer'],
    ['packed', 'broken'],
    ['script', 'broken'],
    ['two', 'not one image'],
    ['missing', 'not an image'],
    ['sparse', 'larger than what it holds'],
    ['many', 'too many files'],
    ['broken', 'cannot be told'],
    ['global', 'read in different ways'],
    ['outer', 'read in different ways'],
    ['folder', 'read in different ways'],
    ['sized', 'larger than what it holds'],
    ['linked', 'larger than what it holds'],
    ['after', 'something follows its end'],
  ])('is refused when it is %s', (kind, why) => {
    const { status, said } = check(kind);
    expect(said).toMatch(new RegExp(`^::error::.*${why}`));
    expect(said).not.toContain('Traceback');
    expect(status).toBe(1);
  });

  it('is refused by its size, as a file and once unpacked', () => {
    expect(check('good', 5000).said).toContain('The image is too large.');
    expect(check('large', 80_000).status).toBe(0);
    expect(check('large', 30_000).status).toBe(1);
    expect(check('repeated', 30_000).said).toContain('once unpacked');
  });
});
