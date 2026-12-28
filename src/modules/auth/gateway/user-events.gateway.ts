import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  MessageBody,
  ConnectedSocket,
  OnGatewayInit,
  WsException,
} from '@nestjs/websockets';
import { Logger } from '@nestjs/common';
import { Server, Socket } from 'socket.io';
import { WsAuthService } from '../services/ws-auth.service';
import { installWsAuth } from '../utils/ws-auth-middleware.util';
import { WS_CORS } from '../../../config/cors-origin.config';
import { carriesAdminReach } from '../utils/credential-ceiling.util';
import { AuthenticatedUser } from '../interfaces/authenticated-user.interface';

export interface AlertNotificationPayload {
  id: string;
  kind: 'fired' | 'resolved';
  alertname: string;
  severity: string;
  summary: string;
  applicationId: string | null;
  applicationSlug: string | null;
  startsAt: string;
}

/**
 * Per-user WebSocket gateway. Clients join the room `user:{fluiUserId}` to
 * receive events scoped to their account (e.g. post-OAuth-callback "refresh
 * this page now" signals).
 *
 * Namespace: /user
 */
export interface ScalingNotificationPayload {
  id: string;
  clusterId: string;
  groupId: string;
  outcome: string;
  tone: 'info' | 'success' | 'warning' | 'error';
  title: string;
  body: string;
  tab: 'now' | 'history';
  retry: boolean;
}

@WebSocketGateway({
  cors: WS_CORS,
  namespace: '/user',
})
export class UserEventsGateway implements OnGatewayInit {
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(UserEventsGateway.name);

  constructor(private readonly wsAuth: WsAuthService) {}

  afterInit(server: Server): void {
    installWsAuth(server, this.wsAuth, this.logger);
  }

  @SubscribeMessage('subscribe:user')
  handleSubscribe(
    @MessageBody() data: { userId: string },
    @ConnectedSocket() client: Socket,
  ): void {
    const auth = client.data.user;
    if (!auth) {
      throw new WsException('Unauthenticated');
    }
    // `carriesAdminReach` and not `isAdmin` (decision 119): an agent key is
    // issued *as* its principal, so an administrator's read-only key arrived
    // here with the bypass and could follow anybody's event stream. A key that
    // declares a ceiling gets only its own principal's room; a browser session
    // declares none and is unaffected.
    if (!carriesAdminReach(auth) && data.userId !== auth.userId) {
      this.logger.warn(
        `User ${auth.userId} attempted to subscribe to foreign room user:${data.userId}`,
      );
      throw new WsException('Forbidden: cannot subscribe to another user');
    }
    // The room carries alerts on every application the person sees.
    if (auth.temporaryInstancesOnly) {
      throw new WsException('Forbidden: this key follows only its instances');
    }
    const room = `user:${data.userId}`;
    client.join(room);
    this.logger.log(`Client ${client.id} (user=${auth.userId}) joined ${room}`);
    client.emit('subscribed', { room });
  }

  @SubscribeMessage('unsubscribe:user')
  handleUnsubscribe(
    @MessageBody() data: { userId: string },
    @ConnectedSocket() client: Socket,
  ): void {
    const room = `user:${data.userId}`;
    client.leave(room);
    client.emit('unsubscribed', { room });
  }

  /**
   * Fired only on a transition — an alert starting or recovering. Alertmanager repeats
   * a firing alert every few hours; relaying those would turn the bell into a metronome.
   */
  emitScaling(fluiUserId: string, payload: ScalingNotificationPayload): void {
    this.server.to(`user:${fluiUserId}`).emit('scaling:event', payload);
  }

  /** Whoever has this namespace open right now, once each, as their socket authenticated them. */
  async connectedUsers(): Promise<AuthenticatedUser[]> {
    const byId = new Map<string, AuthenticatedUser>();
    for (const socket of await this.server.fetchSockets()) {
      const user = (socket.data as { user?: AuthenticatedUser }).user;
      if (!user?.userId || user.temporaryInstancesOnly) continue;
      if (!byId.has(user.userId)) byId.set(user.userId, user);
    }
    return [...byId.values()];
  }

  emitAlert(fluiUserId: string, payload: AlertNotificationPayload): void {
    const room = `user:${fluiUserId}`;
    this.server.to(room).emit('alert:transition', payload);
    this.logger.log(
      `Emitted alert:transition (${payload.kind} ${payload.alertname}) to ${room}`,
    );
  }

  emitGithubConnected(
    fluiUserId: string,
    payload: { githubLogin: string; installationId: string | null },
  ): void {
    const room = `user:${fluiUserId}`;
    this.server.to(room).emit('github:connected', payload);
    this.logger.log(
      `Emitted github:connected to ${room} (${payload.githubLogin})`,
    );
  }
}
