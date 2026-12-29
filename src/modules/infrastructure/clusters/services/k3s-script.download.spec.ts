jest.mock('@kubernetes/client-node', () => ({}));

import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { K3sScriptService } from './k3s-script.service';

const base = {
  clusterId: 'c1',
  clusterName: 'wc',
  k3sToken: 't',
  instanceId: 'wc-master',
  instanceName: 'wc-master',
  provider: 'hetzner',
};

/** The line of the boot script that fetches the install script, run for real. */
function download(script: string, port: number, to: string) {
  const line = /if ! (curl .+?) -o \/tmp\/k3s-master-init\.sh; then/.exec(
    script,
  )![1];
  const run = spawn('/bin/bash', ['-c', `${line} -o ${to}`], {
    env: {
      PATH: '/usr/bin:/bin',
      SCRIPTS_BASE_URL: `http://127.0.0.1:${port}`,
    },
  });
  return new Promise<number | null>((resolve) => run.on('close', resolve));
}

describe('the download that starts an install', () => {
  it('is tried again when the connection is cut halfway', async () => {
    const body = '#!/bin/bash\necho installed\n';
    let connections = 0;
    const server = net.createServer((socket) => {
      connections++;
      socket.on('error', () => undefined);
      socket.once('data', () => {
        const head = `HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`;
        if (connections > 1) return socket.end(head + body);
        socket.write(head + body.slice(0, 5), () => socket.resetAndDestroy());
      });
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flui-download-'));
    const to = path.join(dir, 'script.sh');
    try {
      const script = await new K3sScriptService().generateMasterScript(base);
      const { port } = server.address() as net.AddressInfo;

      expect(await download(script, port, to)).toBe(0);
      expect(connections).toBe(2);
      expect(fs.readFileSync(to, 'utf-8')).toBe(body);
    } finally {
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
