import {
  ConnectedSocket,
  MessageBody,
  SubscribeMessage,
  WebSocketGateway,
} from '@nestjs/websockets';
import type { Socket } from 'socket.io';
import { WS_CORS } from '../../config/cors-origin.config';
import { AuditService } from '../audit/audit.service';
import { WsAuthService } from '../auth/services/ws-auth.service';
import { WorkspaceEntity } from './entities/workspace.entity';
import {
  OpenMessage,
  Seat,
  WorkspaceDoor,
  between,
  folderOf,
} from './workspace-door';
import { WorkspaceLifecycleService } from './workspace-lifecycle.service';
import {
  OpenTerminal,
  WorkspaceRuntimeService,
} from './workspace-runtime.service';
import { WorkspacesService } from './workspaces.service';
import {
  AGENT_NAMES,
  AgentName,
  Opening,
  TERMINAL_NAME,
  openingCommand,
} from './workspaces.core';

const INPUT_MAX = 64 * 1024;

interface OpenTerminalMessage extends OpenMessage {
  terminal?: unknown;
  opening?: { do?: unknown; agent?: unknown };
  cols?: unknown;
  rows?: unknown;
}

/** The terminals of a Workspace in a page. */
@WebSocketGateway({ cors: WS_CORS, namespace: '/workspaces' })
export class WorkspaceTerminalGateway extends WorkspaceDoor<
  OpenTerminal,
  OpenTerminalMessage
> {
  protected readonly opened = 'workspace terminal opened';

  constructor(
    wsAuth: WsAuthService,
    workspaces: WorkspacesService,
    lifecycle: WorkspaceLifecycleService,
    private readonly runtime: WorkspaceRuntimeService,
    audit: AuditService,
  ) {
    super(wsAuth, workspaces, lifecycle, audit);
  }

  @SubscribeMessage('input')
  input(@ConnectedSocket() socket: Socket, @MessageBody() data: unknown): void {
    if (typeof data !== 'string' || data.length > INPUT_MAX) return;
    this.seats.get(socket.id)?.line?.write(data);
  }

  @SubscribeMessage('resize')
  resize(
    @ConnectedSocket() socket: Socket,
    @MessageBody() size: { cols?: unknown; rows?: unknown },
  ): void {
    this.seats
      .get(socket.id)
      ?.line?.resize(
        between(size?.cols, 20, 500, 80),
        between(size?.rows, 5, 200, 24),
      );
  }

  protected async connect(
    socket: Socket,
    seat: Seat<OpenTerminal>,
    workspace: WorkspaceEntity,
    message: OpenTerminalMessage,
  ): Promise<void> {
    const name =
      typeof message.terminal === 'string' &&
      TERMINAL_NAME.test(message.terminal)
        ? message.terminal
        : 'main';
    const start = await this.startOf(workspace, name, message.opening);
    const terminal = await this.runtime.openTerminal(
      workspace,
      [
        'workspace-terminal',
        name,
        folderOf(message.folder),
        start ?? '',
        socket.id,
      ],
      {
        cols: between(message.cols, 20, 500, 80),
        rows: between(message.rows, 5, 200, 24),
      },
      {
        data: (text) => this.pass(socket, seat, 'data', text, text.length),
        end: () => {
          if (seat.left) return;
          socket.emit('ended');
          void this.leave(seat);
        },
      },
    );
    if (this.hold(seat, terminal)) socket.emit('opened', { terminal: name });
  }

  /**
   * What a new terminal starts with. One already there keeps what it runs; with
   * nothing but its shell, the program is started again at the prompt.
   */
  private async startOf(
    workspace: WorkspaceEntity,
    name: string,
    asked: OpenTerminalMessage['opening'],
  ): Promise<string | null> {
    const opening = openingOf(asked);
    if (!opening) return null;
    const command = openingCommand(
      opening,
      await this.workspaces.reachesFlui(workspace.id),
    );
    if (!command) return null;
    if (await this.runtime.atRest(workspace, name)) {
      await this.runtime
        .typeAt(workspace, name, command)
        .catch((error) => this.logger.debug(String(error)));
    }
    // Without it the shell stays in front, and an agent at work looks like none.
    return `set -m; ${command}`;
  }
}

function openingOf(opening: OpenTerminalMessage['opening']): Opening | null {
  const { do: what, agent } = opening ?? {};
  if (what !== 'install' && what !== 'run') return null;
  return AGENT_NAMES.includes(agent as AgentName)
    ? { do: what, agent: agent as AgentName }
    : null;
}
