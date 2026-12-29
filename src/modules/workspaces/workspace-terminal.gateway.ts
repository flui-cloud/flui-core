import { HttpException, Logger } from '@nestjs/common';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayDisconnect,
  OnGatewayInit,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { isUUID } from 'class-validator';
import type { Server, Socket } from 'socket.io';
import { WS_CORS } from '../../config/cors-origin.config';
import { AuditService } from '../audit/audit.service';
import type { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { WsAuthService } from '../auth/services/ws-auth.service';
import { installWsAuth } from '../auth/utils/ws-auth-middleware.util';
import { WorkspaceEntity } from './entities/workspace.entity';
import { WorkspaceLifecycleService } from './workspace-lifecycle.service';
import {
  OpenTerminal,
  WorkspaceRuntimeService,
} from './workspace-runtime.service';
import { WorkspacesService } from './workspaces.service';
import {
  AGENT_NAMES,
  AgentName,
  START_LIMIT_MS,
  TERMINAL_NAME,
  TERMINAL_USE_S,
  USE_KIND,
  WORKSPACE_CODE,
  WORKSPACE_STATUS,
  openingCommand,
} from './workspaces.core';

const INPUT_MAX = 64 * 1024;
const UNREAD_MAX = 256 * 1024;
const LOOK_EVERY_MS = 1_000;
const SEATS_PER_PERSON = 20;
const OPENINGS_PER_MINUTE = 60;
// eslint-disable-next-line no-control-regex
const FOLDER = /^\/work(\/(?!\.\.?(\/|$))[^/\x00-\x1f\x7f']+)*$/;

const SIGN_IN_AGAIN = {
  code: WORKSPACE_CODE.SIGN_IN_AGAIN,
  message:
    'This browser signed in before Flui was updated. Sign in again to open your Workspace here.',
};

interface OpenMessage {
  workspaceId?: unknown;
  terminal?: unknown;
  folder?: unknown;
  opening?: { do?: unknown; agent?: unknown };
  cols?: unknown;
  rows?: unknown;
}

interface Seat {
  socketId: string;
  userId: string;
  workspaceId: string;
  terminal?: OpenTerminal;
  beat?: NodeJS.Timeout;
  unread: number;
  paused: boolean;
  left: boolean;
}

const between = (value: unknown, min: number, max: number, usual: number) =>
  typeof value === 'number' && Number.isFinite(value)
    ? Math.min(max, Math.max(min, Math.floor(value)))
    : usual;

/**
 * The terminal of a Workspace in a page. It is a door into that one container
 * and never into the server under it, and only its owner's own browser opens
 * it: a key or an agent is turned away. Who asks is checked at every opening,
 * a reconnection included, and signing out closes it.
 */
@WebSocketGateway({
  cors: WS_CORS,
  namespace: '/workspaces',
})
export class WorkspaceTerminalGateway
  implements OnGatewayInit, OnGatewayDisconnect
{
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(WorkspaceTerminalGateway.name);
  private readonly seats = new Map<string, Seat>();
  private readonly opening = new Set<string>();
  private readonly openings = new Map<
    string,
    { since: number; count: number }
  >();

  constructor(
    private readonly wsAuth: WsAuthService,
    private readonly workspaces: WorkspacesService,
    private readonly lifecycle: WorkspaceLifecycleService,
    private readonly runtime: WorkspaceRuntimeService,
    private readonly audit: AuditService,
  ) {}

  afterInit(server: Server): void {
    installWsAuth(server, this.wsAuth, this.logger);
  }

  async handleDisconnect(socket: Socket): Promise<void> {
    const seat = this.seats.get(socket.id);
    if (seat) await this.leave(seat);
  }

  @SubscribeMessage('open')
  async open(
    @ConnectedSocket() socket: Socket,
    @MessageBody() message: OpenMessage,
  ): Promise<void> {
    // One at a time: a second one passing by would lose sight of the first.
    if (this.opening.has(socket.id)) return;
    this.opening.add(socket.id);
    try {
      await this.sit(socket, message);
    } finally {
      this.opening.delete(socket.id);
    }
  }

  private async sit(socket: Socket, message: OpenMessage): Promise<void> {
    const before = this.seats.get(socket.id);
    if (before) await this.leave(before);
    const { user, webSessionId, olderSignIn } = socket.data as {
      user?: AuthenticatedUser;
      webSessionId?: string;
      olderSignIn?: boolean;
    };
    const id = message?.workspaceId;
    const refusal =
      user && !webSessionId && olderSignIn
        ? SIGN_IN_AGAIN
        : this.refusal(user, webSessionId, id);
    if (refusal || !user || typeof id !== 'string') {
      socket.emit('refused', refusal);
      return;
    }
    const seat: Seat = {
      socketId: socket.id,
      userId: user.userId,
      workspaceId: id,
      unread: 0,
      paused: false,
      left: false,
    };
    this.seats.set(socket.id, seat);
    try {
      const workspace = await this.workspaces.opened(user, id);
      await this.lifecycle.takeUp(id, this.useOf(socket.id));
      if (!socket.connected) await this.leave(seat);
      this.keepUp(seat);
      const on = await this.waitUntilOn(socket, seat, user, workspace.id);
      if (!on) return;
      await this.connect(socket, seat, on, message);
      await this.record(user, workspace, 'ok');
    } catch (error) {
      await this.leave(seat);
      const { code, message: why } = wordsOf(error);
      socket.emit('refused', { code, message: why });
      await this.record(user, { id }, 'refused');
    }
  }

  /** Before anything is looked up, started or written down. */
  private refusal(
    user: AuthenticatedUser | undefined,
    webSessionId: string | undefined,
    id: unknown,
  ): { code: string | null; message: string } | null {
    if (!user || !webSessionId) {
      return {
        code: WORKSPACE_CODE.FOR_PEOPLE,
        message: 'A Workspace is opened by its owner, from the dashboard.',
      };
    }
    if (!isUUID(id))
      return { code: null, message: 'There is no such Workspace' };
    const taken = [...this.seats.values()].filter(
      (s) => s.userId === user.userId,
    );
    if (taken.length >= SEATS_PER_PERSON || this.tooOften(user.userId)) {
      return {
        code: null,
        message:
          'Too many terminals are open at once. Close some and try again in a minute.',
      };
    }
    return null;
  }

  private tooOften(userId: string): boolean {
    const now = Date.now();
    for (const [id, { since }] of this.openings) {
      if (now - since > 60_000) this.openings.delete(id);
    }
    const mine = this.openings.get(userId) ?? { since: now, count: 0 };
    mine.count += 1;
    this.openings.set(userId, mine);
    return mine.count > OPENINGS_PER_MINUTE;
  }

  @SubscribeMessage('input')
  input(@ConnectedSocket() socket: Socket, @MessageBody() data: unknown): void {
    if (typeof data !== 'string' || data.length > INPUT_MAX) return;
    this.seats.get(socket.id)?.terminal?.write(data);
  }

  @SubscribeMessage('resize')
  resize(
    @ConnectedSocket() socket: Socket,
    @MessageBody() size: { cols?: unknown; rows?: unknown },
  ): void {
    this.seats
      .get(socket.id)
      ?.terminal?.resize(
        between(size?.cols, 20, 500, 80),
        between(size?.rows, 5, 200, 24),
      );
  }

  /** Says each step to the page, and gives up when the Workspace does. */
  private async waitUntilOn(
    socket: Socket,
    seat: Seat,
    user: AuthenticatedUser,
    id: string,
  ): Promise<WorkspaceEntity | null> {
    const limit = Date.now() + START_LIMIT_MS + 60_000;
    let said = '';
    while (!seat.left && Date.now() < limit) {
      const now = await this.workspaces.owned(user, id);
      if (now.status !== said) {
        said = now.status;
        socket.emit('state', { status: now.status, reason: now.reason });
      }
      if (now.status === WORKSPACE_STATUS.RUNNING) return now;
      if (now.status !== WORKSPACE_STATUS.STARTING) break;
      await new Promise((resolve) => setTimeout(resolve, LOOK_EVERY_MS));
    }
    if (!seat.left) await this.leave(seat);
    return null;
  }

  private async connect(
    socket: Socket,
    seat: Seat,
    workspace: WorkspaceEntity,
    message: OpenMessage,
  ): Promise<void> {
    const name =
      typeof message.terminal === 'string' &&
      TERMINAL_NAME.test(message.terminal)
        ? message.terminal
        : 'main';
    const folder =
      typeof message.folder === 'string' && FOLDER.test(message.folder)
        ? message.folder
        : '/work';
    const start = openingOf(message.opening);
    const terminal = await this.runtime.openTerminal(
      workspace,
      ['workspace-terminal', name, folder, start ?? '', socket.id],
      {
        cols: between(message.cols, 20, 500, 80),
        rows: between(message.rows, 5, 200, 24),
      },
      {
        data: (text) => this.pass(socket, seat, text),
        end: () => {
          if (seat.left) return;
          socket.emit('ended');
          void this.leave(seat);
        },
      },
    );
    if (seat.left) {
      terminal.close();
      return;
    }
    seat.terminal = terminal;
    socket.emit('opened', { terminal: name });
  }

  /** A page that cannot keep up is waited for, instead of filling the memory of Flui. */
  private pass(socket: Socket, seat: Seat, text: string): boolean {
    // Still read to the end: held back, the program there could not leave.
    if (seat.left) return true;
    seat.unread += text.length;
    socket.emit('data', text, () => {
      seat.unread -= text.length;
      if (seat.paused && seat.unread < UNREAD_MAX / 2) {
        seat.paused = false;
        seat.terminal?.resume();
      }
    });
    if (seat.unread > UNREAD_MAX && seat.terminal) seat.paused = true;
    return !seat.paused;
  }

  private keepUp(seat: Seat): void {
    if (seat.left) return;
    const use = this.useOf(seat.socketId);
    seat.beat = setInterval(
      () =>
        void this.lifecycle
          .renew(seat.workspaceId, use)
          .catch((error) => this.logger.warn(String(error))),
      (TERMINAL_USE_S * 1_000) / 3,
    );
  }

  private async leave(seat: Seat): Promise<void> {
    if (seat.left) return;
    seat.left = true;
    const { socketId } = seat;
    if (this.seats.get(socketId) === seat) this.seats.delete(socketId);
    clearInterval(seat.beat);
    seat.terminal?.close();
    await this.lifecycle
      .release(seat.workspaceId, USE_KIND.TERMINAL, socketId)
      .catch(() => undefined);
  }

  private useOf(socketId: string) {
    return {
      kind: USE_KIND.TERMINAL,
      ref: socketId,
      seconds: TERMINAL_USE_S,
    };
  }

  private record(
    user: AuthenticatedUser,
    workspace: Pick<WorkspaceEntity, 'id'>,
    outcome: 'ok' | 'refused',
  ): Promise<void> {
    return this.audit.record({
      userId: user.userId,
      email: user.email,
      actorKind: 'user',
      action: 'workspace terminal opened',
      target: { workspaceId: workspace.id },
      outcome,
      dataAccess: true,
    });
  }
}

function openingOf(opening: OpenMessage['opening']): string | null {
  const { do: what, agent } = opening ?? {};
  if (what !== 'install' && what !== 'run') return null;
  return AGENT_NAMES.includes(agent as AgentName)
    ? openingCommand({ do: what, agent: agent as AgentName })
    : null;
}

function wordsOf(error: unknown): { code: string | null; message: string } {
  if (error instanceof HttpException) {
    const said = error.getResponse() as { code?: string };
    return { code: said.code ?? null, message: error.message };
  }
  return {
    code: null,
    message: 'The terminal could not be opened. Try again in a moment.',
  };
}
