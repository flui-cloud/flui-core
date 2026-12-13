import { createInterface } from 'node:readline';
import { McpProxy } from './mcp-proxy';

export function serveStdio(
  proxy: McpProxy,
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
): Promise<void> {
  return new Promise((resolve) => {
    const pending = new Set<Promise<void>>();
    const write = (message: unknown) =>
      output.write(`${JSON.stringify(message)}\n`);
    const lines = createInterface({ input, crlfDelay: Infinity });
    lines.on('line', (line) => {
      const text = line.trim();
      if (!text) return;
      let message: unknown;
      try {
        message = JSON.parse(text);
      } catch {
        write({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        });
        return;
      }
      const job: Promise<void> = proxy
        .handle(message)
        .then((reply) => {
          if (reply) write(reply);
        })
        .catch(() => undefined)
        .finally(() => pending.delete(job));
      pending.add(job);
    });
    lines.on('close', () => {
      void Promise.allSettled(pending).then(() => resolve());
    });
  });
}
