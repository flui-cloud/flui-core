import { createServer, type Server } from 'node:net';
import {
  TUNNEL_HOST,
  isTunnelPortFree,
  pickTunnelPort,
} from './tunnel-local-port';

function occupy(port = 0): Promise<{ server: Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen({ host: TUNNEL_HOST, port }, () => {
      const address = server.address();
      resolve({
        server,
        port: typeof address === 'object' && address ? address.port : port,
      });
    });
  });
}

function release(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

async function freePort(): Promise<number> {
  const { server, port } = await occupy();
  await release(server);
  return port;
}

describe('tunnel local port', () => {
  it('sees a port another program holds on 127.0.0.1 as taken', async () => {
    const { server, port } = await occupy();
    try {
      expect(await isTunnelPortFree(port)).toBe(false);
    } finally {
      await release(server);
    }
    expect(await isTunnelPortFree(port)).toBe(true);
  });

  it('refuses a chosen port that is taken, naming it and --local-port', async () => {
    const { server, port } = await occupy();
    try {
      await expect(
        pickTunnelPort({ requested: port, fallback: port }),
      ).rejects.toThrow(
        `${TUNNEL_HOST}:${port} is already in use by another program. Choose a free port with --local-port.`,
      );
    } finally {
      await release(server);
    }
  });

  it('keeps a chosen port that is free', async () => {
    const port = await freePort();
    expect(await pickTunnelPort({ requested: port, fallback: 1 })).toBe(port);
  });

  it('moves a taken default to the next port that really binds', async () => {
    const { server, port } = await occupy();
    try {
      const picked = await pickTunnelPort({ fallback: port, span: 50 });
      expect(picked).not.toBe(port);
      expect(picked).toBeGreaterThan(port);
      expect(await isTunnelPortFree(picked)).toBe(true);
    } finally {
      await release(server);
    }
  });
});
