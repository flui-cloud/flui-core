import { Logger } from '@nestjs/common';
import { ExpressAdapter } from '@nestjs/platform-express';
import type { Server } from 'node:http';
import type { Socket } from 'node:net';

const CLOSE_GRACE_MS = Number(process.env.FLUI_HTTP_CLOSE_GRACE_MS) || 30_000;

/**
 * A server stops only when its last connection does, and an event stream a
 * browser keeps open never ends by itself: the shutdown would wait on it until
 * the container is killed, skipping everything that comes after. Requests in
 * flight get a while to finish, then what is left is cut.
 *
 * The limit sits on the server and not on this adapter's `close()`, because
 * socket.io closes the same server first and waits for it there.
 */
export class BoundedCloseAdapter extends ExpressAdapter {
  constructor(private readonly graceMs = CLOSE_GRACE_MS) {
    super();
  }

  initHttpServer(
    options: Parameters<ExpressAdapter['initHttpServer']>[0],
  ): void {
    super.initHttpServer(options);
    boundClose(this.getHttpServer(), this.graceMs);
  }
}

function boundClose(server: Server, graceMs: number): void {
  const sockets = new Set<Socket>();
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });

  let timer: NodeJS.Timeout | undefined;
  server.once('close', () => clearTimeout(timer));

  const close = server.close.bind(server);
  server.close = (callback) => {
    timer ??= setTimeout(() => {
      new Logger(BoundedCloseAdapter.name).log(
        `Closing ${sockets.size} connection(s) still open after ${Math.round(graceMs / 1000)}s`,
      );
      for (const socket of sockets) socket.destroy();
    }, graceMs);
    return close(callback);
  };
}
