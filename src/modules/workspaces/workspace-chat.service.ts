import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { WorkspaceChatDto } from './dto/workspace.dto';
import { WorkspaceEntity } from './entities/workspace.entity';
import { Chat, chatsSaid, plansMayChat } from './workspace-chat.core';
import { chatProgram } from './workspace-chat.program';
import {
  OpenStream,
  WorkspaceRuntimeService,
} from './workspace-runtime.service';
import { WorkspacesService } from './workspaces.service';
import { AGENTS, AgentName } from './workspaces.core';

const INSTALL_LIMIT_MS = 30_000;

export interface ChatWanted {
  id: string;
  /** The last thing the page already has. */
  after: number;
  agent: AgentName | null;
  folder: string;
}

/**
 * Conversations with the agents of a Workspace. They live in the Workspace:
 * Flui carries them to their owner's page and keeps none of their words.
 */
@Injectable()
export class WorkspaceChatService {
  private readonly logger = new Logger(WorkspaceChatService.name);
  /** The machines that have the program, by the version they have. */
  private readonly ready = new Map<string, string>();
  private readonly bringing = new Map<string, Promise<void>>();

  constructor(
    private readonly workspaces: WorkspacesService,
    private readonly runtime: WorkspaceRuntimeService,
  ) {}

  async list(
    owner: AuthenticatedUser,
    id: string,
  ): Promise<WorkspaceChatDto[]> {
    const workspace = await this.workspaces.on(owner, id);
    const chats = await this.answered(workspace, () => this.look(workspace));
    return chats.map(({ seen: _, at, ...chat }) => ({
      ...chat,
      label: AGENTS[chat.agent].label,
      updatedAt: at,
    }));
  }

  async forget(
    owner: AuthenticatedUser,
    id: string,
    chat: string,
  ): Promise<void> {
    const workspace = await this.workspaces.on(owner, id);
    await this.answered(workspace, () => this.ask(workspace, 'forget', chat));
  }

  async look(workspace: WorkspaceEntity): Promise<Chat[]> {
    return chatsSaid(await this.ask(workspace, 'list'));
  }

  async open(
    workspace: WorkspaceEntity,
    wanted: ChatWanted,
    on: { data: (text: string) => boolean; end: () => void },
  ): Promise<OpenStream> {
    await this.bring(workspace);
    const flags = [
      ...((await this.workspaces.reachesFlui(workspace.id)) ? ['flui'] : []),
      ...(plansMayChat() ? ['plans'] : []),
    ];
    let answered = false;
    return this.runtime.openStream(
      workspace,
      chatProgram().run(
        'attach',
        wanted.id,
        String(wanted.after),
        wanted.agent ?? '',
        wanted.folder,
        ...flags,
      ),
      {
        data: (text) => {
          answered = true;
          return on.data(text);
        },
        end: () => {
          if (!answered) this.ready.delete(workspace.id);
          on.end();
        },
      },
    );
  }

  private async ask(
    workspace: WorkspaceEntity,
    ...args: string[]
  ): Promise<string> {
    await this.bring(workspace);
    try {
      return await this.runtime.run(workspace, chatProgram().run(...args));
    } catch (error) {
      // Its owner may have cleared the folder it was in.
      this.ready.delete(workspace.id);
      throw error;
    }
  }

  private async bring(workspace: WorkspaceEntity): Promise<void> {
    const { version, install } = chatProgram();
    const has = `${workspace.generation}:${version}`;
    if (this.ready.get(workspace.id) === has) return;
    const key = `${workspace.id}:${has}`;
    const now =
      this.bringing.get(key) ??
      this.runtime
        .run(workspace, install.command, install.input, INSTALL_LIMIT_MS)
        .then(() => void this.ready.set(workspace.id, has))
        .finally(() => this.bringing.delete(key));
    this.bringing.set(key, now);
    await now;
  }

  private async answered<T>(
    { id, name }: WorkspaceEntity,
    work: () => Promise<T>,
  ): Promise<T> {
    try {
      return await work();
    } catch (error) {
      this.logger.debug(`Workspace ${id}: ${String(error)}`);
      throw new ServiceUnavailableException(
        `${name} did not answer as expected. Try again, or turn it off and on.`,
      );
    }
  }
}
