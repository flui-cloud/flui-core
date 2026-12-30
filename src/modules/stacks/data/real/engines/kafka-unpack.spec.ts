import { spawnSync } from 'node:child_process';
import { KAFKA_SCRIPT } from './kafka-script.core';

const python = (script: string, then: string): unknown => {
  const { stdout, stderr } = spawnSync('python3', ['-I', '-'], {
    input: `import json, os, sys, time\nSTART = 0\nclass Told(Exception): pass\ndef refuse(why): raise SystemExit('refused ' + why)\n${script}\n${then}\n`,
    encoding: 'utf8',
  });
  if (stderr) throw new Error(stderr);
  return JSON.parse(stdout);
};

describe('what a client packed is looked into', () => {
  /** What the client of Java wrote for the connectors of a Kafka Connect, and what lz4 makes when its blocks go on from each other. */
  const SNAPPY =
    'glNOQVBQWQAAAAABAAAAAQAAANCrA1xSAAAAIHRhcmdldC1zdGF0ZS1wYXkmeyIFDGwiOiJTVEFSVEVEIn0AugIAFAIaY29ubmVjdG9yAShEkgJ7InByb3BlcnRpZXMiOnsiFR9QLmNsYXNzIjoiaW8uZGViZXppdW0uGR4scG9zdGdyZXNxbC5QDQsAQxFacCIsImRhdGFiYXNlLnBhc3N3b3JkIjoibm90LWEtFREQLCJuYW0BokBwYXkifX0AwAMAFAQUdGFzawGaDC0wngP+nADunAABiOoDAQxUYXNrQuIA';
  const LZ4 =
    'BCJNGGBAgtkAAADxCVIAAAAgdGFyZ2V0LXN0YXRlLXBheSZ7IgwA8A0iOiJTVEFSVEVEIn0AugIAFAIaY29ubmVjdG9yKAD1A5ICeyJwcm9wZXJ0aWVzIjp7Ih8A9gYuY2xhc3MiOiJpby5kZWJleml1bS4eAMNwb3N0Z3Jlc3FsLlALABRDWgD1DiIsImRhdGFiYXNlLnBhc3N3b3JkIjoibm90LWEtEQDwCywibmFtZSI6InBheSJ9fQDAAwAUBBR0YXNrmgBPLTCeA5wAaQCIAA8DAShIVGFza+IAUHkifX0AAAAAAA==';
  const LINKED =
    'BCJNGERAXhYBAADPc2hvcCBvcmRlcnMgDAD/////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////3FAgc2hvcAoBAAAP/P//////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////6FBwIG9yZCgAAAAPDAD///+Q8BBjb25uZWN0b3ItcGF5IHsicHJvcGVydGllcyI6e319AAAAAI68TQA=';
  const look = (code: string) =>
    python(
      KAFKA_SCRIPT,
      `
from base64 import b64decode
snappy, lz4_, linked = (b64decode(x) for x in ('${SNAPPY}', '${LZ4}', '${LINKED}'))
one = snappy[20:]
def read(codec, data, most=1 << 24, seconds=5):
    try:
        out = unpacked(codec, data, most, time.monotonic() + seconds)
    except Aside as why:
        return str(why)
    return None if out is None else bytes(out)
${code}`,
    );

  it('as it was, however it was put together', () => {
    expect(
      look(`
same = read(2, snappy)
print(json.dumps([
    has_connector(same, 1e12) and not has_connector(same.replace(b'connector-', b'elsewhere-').replace(b'task-', b'else-'), 1e12),
    len(same), read(2, one) == same, read(2, snappy * 2) == same * 2,
    read(3, lz4_) == same, read(3, lz4_ * 2) == same * 2,
    read(3, linked) == b'shop orders ' * 11000 + b'connector-pay {"properties":{}}',
    read(1, zlib.compress(same, 9, 31)) == same if sys.version_info >= (3, 11) else True,
    read(0, same) == same,
]))`),
    ).toEqual([true, 427, true, true, true, true, true, true, true]);
  });

  it('only so far and for so long', () => {
    expect(
      look(`
bomb = b'\\xff\\xff\\xff\\xff\\x07\\x00A' + b'\\xfe\\x01\\x00' * 300000
began = time.monotonic()
print(json.dumps([len(read(2, bomb, 1 << 20)), len(read(3, linked, 5000)), read(2, snappy, seconds=0), read(3, lz4_, seconds=0), len(read(3, lz4_, 427)), len(read(2, one, 427)), time.monotonic() - began < 5]))`),
    ).toEqual([1 << 20, 5000, 'TIME', 'TIME', 427, 427, true]);
  });

  it('and never for good when it is damaged', () => {
    expect(
      look(`
import random
random.seed(1)
whole, bad = [(2, snappy), (2, one), (3, lz4_), (3, linked)], 0
for _ in range(2000):
    codec, z = random.choice(whole)
    z = bytearray(z)
    for _ in range(4):
        z[random.randrange(len(z))] = random.randrange(256)
    bad += len(read(codec, bytes(z)) or b'') > 1 << 24
print(json.dumps([bad, read(4, b'zstd'), read(7, b'?'), len(read(2, b'')), read(3, b'\\0' * 9), read(3, lz4_[:-9]), read(2, one[:-9])]))`),
    ).toEqual([0, null, null, 0, null, null, null]);
  });
});
