import { Logger } from '@nestjs/common';
import type { Server, Socket } from 'socket.io';

const logger = new Logger('KeySockets');
const servers = new Set<Pick<Server, 'in'>>();

const ofKey = (keyId: string) => `api-key:${keyId}`;
const ofOwner = (userId: string) => `api-key-owner:${userId}`;

export function trackKeySockets(server: Pick<Server, 'in'>): void {
  servers.add(server);
}

export function followKey(
  socket: Pick<Socket, 'join'>,
  keyId: string,
  userId: string,
): void {
  void socket.join(ofKey(keyId));
  void socket.join(ofOwner(userId));
}

/**
 * A socket keeps what its key could do when it was opened, so a key that can do
 * less has to open a new one. Reaches the other copies of the API too.
 */
export function closeSocketsOfKey(keyId: string): void {
  close(ofKey(keyId));
}

export function closeSocketsOfOwner(userId: string): void {
  close(ofOwner(userId));
}

function close(room: string): void {
  for (const server of servers) {
    try {
      server.in(room).disconnectSockets(true);
    } catch (err) {
      logger.warn(
        `Could not close the live connections of a key: ${(err as Error).message}`,
      );
    }
  }
}
