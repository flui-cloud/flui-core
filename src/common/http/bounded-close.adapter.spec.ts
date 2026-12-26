import { get } from 'node:http';
import type { AddressInfo } from 'node:net';
import { BoundedCloseAdapter } from './bounded-close.adapter';

const listening = async (graceMs: number) => {
  const adapter = new BoundedCloseAdapter(graceMs);
  adapter.initHttpServer({} as never);
  adapter.getInstance().get('/stream', (_req: unknown, res: any) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: hello\n\n');
  });
  adapter.getInstance().get('/slow', (_req: unknown, res: any) => {
    setTimeout(() => res.end('done'), 60);
  });
  await new Promise<void>((resolve) => adapter.listen(0, () => resolve()));
  const { port } = adapter.getHttpServer().address() as AddressInfo;
  return { adapter, url: (path: string) => `http://127.0.0.1:${port}${path}` };
};

describe('closing the server while someone is still connected', () => {
  it('does not wait for ever on an event stream', async () => {
    const { adapter, url } = await listening(50);
    const cut = new Promise<void>((resolve, reject) => {
      get(url('/stream'), (res) => {
        res.once('data', () => {
          res.once('close', () => resolve());
          res.on('error', () => undefined);
          adapter.close().catch(reject);
        });
      });
    });
    await cut;
  });

  it('sets the limit also when something else closes the server first', async () => {
    const { adapter, url } = await listening(50);
    const response = await new Promise<import('node:http').IncomingMessage>(
      (resolve) => get(url('/stream'), resolve),
    );
    response.on('error', () => undefined).resume();
    await new Promise<void>((resolve) =>
      adapter.getHttpServer().close(() => resolve()),
    );
    await adapter.close();
  });

  it('lets a request in flight finish, and does not wait longer than it', async () => {
    const { adapter, url } = await listening(10_000);
    const body = new Promise<string>((resolve, reject) => {
      const request = get(url('/slow'), { agent: false }, (res) => {
        let text = '';
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () => resolve(text));
      });
      request.on('error', reject);
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const started = Date.now();
    await adapter.close();
    expect(await body).toBe('done');
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
