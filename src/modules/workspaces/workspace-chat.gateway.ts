import {
  ConnectedSocket,
  MessageBody,
  SubscribeMessage,
  WebSocketGateway,
} from '@nestjs/websockets';
import { isUUID } from 'class-validator';
import type { Socket } from 'socket.io';
import { WS_CORS } from '../../config/cors-origin.config';
import { AuditService } from '../audit/audit.service';
import { WsAuthService } from '../auth/services/ws-auth.service';
import { WorkspaceEntity } from './entities/workspace.entity';
import { TOLD, chatEventSaid } from './workspace-chat.core';
import { WorkspaceChatService } from './workspace-chat.service';
import {
  OpenMessage,
  Seat,
  WorkspaceDoor,
  between,
  folderOf,
} from './workspace-door';
import { WorkspaceLifecycleService } from './workspace-lifecycle.service';
import { OpenStream } from './workspace-runtime.service';
import { WorkspacesService } from './workspaces.service';
import { AGENT_NAMES } from './workspaces.core';

/** More than any one thing it says: past this it is not speaking as agreed. */
const LINE_MAX = 1024 * 1024;

interface OpenChatMessage extends OpenMessage {
  chat?: unknown;
  after?: unknown;
  agent?: unknown;
}

/**
 * A conversation with an agent of a Workspace in a page. What is sent was
 * written or chosen there by its owner: Flui adds nothing and keeps nothing.
 */
@WebSocketGateway({ cors: WS_CORS, namespace: '/workspace-chats' })
export class WorkspaceChatGateway extends WorkspaceDoor<
  OpenStream,
  OpenChatMessage
> {
  protected readonly opened = 'workspace conversation opened';

  constructor(
    wsAuth: WsAuthService,
    workspaces: WorkspacesService,
    lifecycle: WorkspaceLifecycleService,
    private readonly chats: WorkspaceChatService,
    audit: AuditService,
  ) {
    super(wsAuth, workspaces, lifecycle, audit);
  }

  @SubscribeMessage('say')
  say(
    @ConnectedSocket() socket: Socket,
    @MessageBody() message: unknown,
  ): boolean {
    return this.tell(socket, TOLD.say(message));
  }

  @SubscribeMessage('answer')
  answer(@ConnectedSocket() socket: Socket, @MessageBody() message: unknown) {
    this.tell(socket, TOLD.answer(message));
  }

  @SubscribeMessage('stop')
  stop(@ConnectedSocket() socket: Socket) {
    this.tell(socket, TOLD.stop());
  }

  /** Whether its owner has the page in front of them: only then is it seen. */
  @SubscribeMessage('look')
  look(@ConnectedSocket() socket: Socket, @MessageBody() on: unknown) {
    this.tell(socket, TOLD.look(on));
  }

  /** Whether it went on its way: a page keeps the words that did not. */
  private tell(socket: Socket, message: object | null): boolean {
    const line = this.seats.get(socket.id)?.line;
    if (!message || !line) return false;
    line.send(message);
    return true;
  }

  protected beat(seat: Seat<OpenStream>): void {
    seat.line?.send({ do: 'ping' });
  }

  protected async connect(
    socket: Socket,
    seat: Seat<OpenStream>,
    workspace: WorkspaceEntity,
    message: OpenChatMessage,
  ): Promise<void> {
    if (!isUUID(message.chat)) {
      socket.emit('refused', {
        code: null,
        message: 'There is no such conversation',
      });
      await this.leave(seat);
      return;
    }
    let rest = '';
    const line = await this.chats.open(
      workspace,
      {
        id: message.chat as string,
        after: between(message.after, 0, Number.MAX_SAFE_INTEGER, 0),
        agent: AGENT_NAMES.find((name) => name === message.agent) ?? null,
        folder: folderOf(message.folder),
      },
      {
        data: (text) => {
          const lines = (rest + text).split('\n');
          rest = lines.pop() ?? '';
          if (rest.length > LINE_MAX) rest = '';
          const events = lines.map(chatEventSaid).filter((e) => e !== null);
          if (!events.length) return !seat.paused;
          return this.pass(socket, seat, 'events', events, text.length);
        },
        end: () => {
          if (seat.left) return;
          socket.emit('ended');
          void this.leave(seat);
        },
      },
    );
    if (this.hold(seat, line)) socket.emit('opened', { chat: message.chat });
  }
}
