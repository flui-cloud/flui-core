import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import type { Namespace, Server, Socket } from 'socket.io';
import { onAccessGrantsChanged } from '../../iam/services/access-grants-changed';
import { LOCAL_JOB } from '../../common/leadership/scheduler-leadership.service';
import { WebSessionEvents } from './web-session.events';
import { WebSessionService } from './web-session.service';

const LOOK_EVERY_MS = 60_000;

const sessionRoom = (id: string): string => `web-session:${id}`;
const personRoom = (id: string): string => `person:${id}`;

/**
 * A socket is checked when it opens and then lives for hours. This is what
 * closes it when the session, the account or the permissions behind it change:
 * a page that may still look opens it again, and is checked again.
 */
@Injectable()
export class LiveSocketsService implements OnModuleInit {
  private readonly logger = new Logger(LiveSocketsService.name);
  private readonly namespaces = new Set<Namespace>();

  constructor(
    private readonly events: WebSessionEvents,
    private readonly sessions: WebSessionService,
  ) {}

  onModuleInit(): void {
    this.events.onEnded((id) => this.closeRoom(sessionRoom(id)));
    onAccessGrantsChanged((principals) => {
      for (const who of principals) this.closePerson(who);
    });
  }

  /** Called by every gateway as it starts, with its own namespace. */
  watch(gateway: Namespace | Server): void {
    // A gateway without a namespace is handed the whole server: its own is "/".
    const own =
      gateway.sockets instanceof Map
        ? (gateway as Namespace)
        : (gateway as Server).sockets;
    this.namespaces.add(own);
    own.on('connection', (socket: Socket) => {
      const { user, webSessionId } = socket.data as {
        user?: { userId?: string; email?: string };
        webSessionId?: string;
      };
      if (user?.userId) void socket.join(personRoom(user.userId));
      if (user?.email) void socket.join(personRoom(user.email));
      if (webSessionId) void socket.join(sessionRoom(webSessionId));
    });
  }

  /** By id or by email, on every copy of the API through the shared adapter. */
  closePerson(who: string): void {
    this.closeRoom(personRoom(who));
  }

  /** Every browser of this person signed out, every connection closed. */
  async signOutEverywhere(userId: string, reason: string): Promise<void> {
    await this.sessions.end({ userId }, reason);
    this.closePerson(userId);
  }

  /** What an event cannot tell: a session that ran out, or ended while Redis was away. */
  @Interval(`${LOCAL_JOB}live-sockets`, LOOK_EVERY_MS)
  async look(): Promise<void> {
    const open = new Map<string, Socket[]>();
    for (const namespace of this.namespaces) {
      for (const socket of namespace.sockets.values()) {
        const id = (socket.data as { webSessionId?: string }).webSessionId;
        if (id) open.set(id, [...(open.get(id) ?? []), socket]);
      }
    }
    if (!open.size) return;
    try {
      const alive = await this.sessions.stillOpen([...open.keys()]);
      for (const [id, sockets] of open) {
        if (!alive.has(id)) sockets.forEach((s) => s.disconnect(true));
      }
    } catch (error) {
      this.logger.warn(`Could not check open connections: ${String(error)}`);
    }
  }

  private closeRoom(room: string): void {
    for (const namespace of this.namespaces) {
      namespace.in(room).disconnectSockets(true);
    }
  }
}
