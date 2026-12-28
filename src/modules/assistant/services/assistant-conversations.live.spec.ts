import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { AgentRequestDto } from '../dto/agent-request.dto';
import { AssistantConversationEntity } from '../entities/assistant-conversation.entity';
import { AgentResult } from '../interfaces/agent';
import { AssistantConversationsService } from './assistant-conversations.service';

/** Whose chat it is and who answers in it are decided by the database. */
const url = process.env.FLUI_COMMANDS_PG_URL;
const live = url ? describe : describe.skip;

live('kept chats on Postgres', () => {
  let db: DataSource;
  let service: AssistantConversationsService;
  const projects = new Map<string, string[]>();
  const ada = { userId: randomUUID(), email: 'ada@example.test' };
  const bob = { userId: randomUUID(), email: 'bob@example.test' };
  const project = randomUUID();
  const as = (who: typeof ada) => who as unknown as AuthenticatedUser;

  beforeAll(async () => {
    db = await new DataSource({
      type: 'postgres',
      url,
      entities: [AssistantConversationEntity],
    }).initialize();
    for (const { userId, email } of [ada, bob]) {
      await db.query(`INSERT INTO users (id, email) VALUES ($1, $2)`, [
        userId,
        `${userId}-${email}`,
      ]);
    }
    await db.query(
      `INSERT INTO projects (id, name, slug) VALUES ($1, $2, $2)`,
      [project, `chat-${project}`],
    );
    const policy = {
      resolveAccess: ({ userId }: { userId: string }) =>
        Promise.resolve({ userId }),
      can: (
        access: { userId: string },
        _permission: string,
        { project: slug }: { project: string },
      ) => projects.get(access.userId)?.includes(slug) ?? false,
    };
    service = new AssistantConversationsService(
      db.getRepository(AssistantConversationEntity),
      {
        encrypt: (t: string) => Buffer.from(t).toString('base64'),
        decrypt: (t: string) => Buffer.from(t, 'base64').toString(),
      } as never,
      policy as never,
    );
  });

  afterAll(async () => {
    await db?.query(`DELETE FROM users WHERE id = ANY($1)`, [
      [ada.userId, bob.userId],
    ]);
    await db?.query(`DELETE FROM projects WHERE id = $1`, [project]);
    await db?.destroy();
  });

  const says = (text: string) => ({
    messages: [{ role: 'user', content: text }],
  });
  const reply =
    (text: string, seen?: (dto: AgentRequestDto) => void) =>
    (dto: AgentRequestDto): Promise<AgentResult> => {
      seen?.(dto);
      return Promise.resolve({
        type: 'message',
        steps: [],
        messages: [...dto.messages, { role: 'assistant', content: text }],
      } as AgentResult);
    };

  it('gives the model only what was said in this chat', async () => {
    const { id } = await service.create(as(ada));
    await service.turn(
      as(ada),
      { conversationId: id, ...says('one') },
      reply('first'),
    );
    let read: unknown;
    await service.turn(
      as(ada),
      {
        conversationId: id,
        messages: [
          { role: 'user', content: 'words of somebody else' },
          { role: 'assistant', content: 'an answer that was never given' },
          { role: 'user', content: 'two' },
        ],
      },
      reply('second', (dto) => (read = dto.messages.map((m) => m.content))),
    );
    expect(read).toEqual(['one', 'first', 'two']);
    const kept = await service.get(as(ada), id);
    expect(kept.title).toBe('one');
    expect(kept.messages).toHaveLength(4);
  });

  it('does not exist for another account', async () => {
    const { id } = await service.create(as(ada));
    expect(await service.list(as(bob))).toEqual([]);
    for (const attempt of [
      () => service.get(as(bob), id),
      () => service.remove(as(bob), id),
      () =>
        service.turn(
          as(bob),
          { conversationId: id, ...says('hi') },
          reply('no'),
        ),
    ]) {
      await expect(attempt()).rejects.toMatchObject({ status: 404 });
    }
  });

  it('keeps the chats of a project apart, and only while it can be reached', async () => {
    await expect(service.create(as(ada), project)).rejects.toMatchObject({
      status: 404,
    });
    projects.set(ada.userId, [`chat-${project}`]);
    const { id } = await service.create(as(ada), project);
    expect((await service.list(as(ada))).map((c) => c.id)).not.toContain(id);
    expect((await service.list(as(ada), project)).map((c) => c.id)).toEqual([
      id,
    ]);
    projects.clear();
    await expect(service.get(as(ada), id)).rejects.toMatchObject({
      status: 404,
    });
  });

  it('answers one device at a time, and keeps the answer of a page that left', async () => {
    const { id } = await service.create(as(ada));
    let finish: () => void;
    const slow = service.turn(
      as(ada),
      { conversationId: id, ...says('slow') },
      (dto) =>
        new Promise((resolve) => {
          finish = () => void reply('done')(dto).then(resolve);
        }),
    );
    while (!finish) await new Promise((go) => setTimeout(go, 5));
    expect(await service.get(as(ada), id)).toMatchObject({
      answering: true,
      messages: [{ content: 'slow' }],
    });
    await expect(
      service.turn(
        as(ada),
        { conversationId: id, ...says('me too') },
        reply('x'),
      ),
    ).rejects.toMatchObject({ response: { code: 'CONVERSATION_BUSY' } });
    finish();
    await slow;
    expect(await service.get(as(ada), id)).toMatchObject({
      answering: false,
      messages: [{ content: 'slow' }, { content: 'done' }],
    });
  });

  it('confirms only what this chat asked, from any device, once', async () => {
    const { id } = await service.create(as(ada));
    const asked = {
      type: 'pending_action',
      steps: [],
      pending: [{ toolCallId: 'call-1' }],
      messages: [
        { role: 'user', content: 'restart it' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'call-1' }] },
      ],
    } as unknown as AgentResult;
    await service.turn(
      as(ada),
      { conversationId: id, ...says('restart it') },
      () => Promise.resolve(asked),
    );
    expect(await service.get(as(ada), id)).toMatchObject({
      waiting: true,
      pending: [{ toolCallId: 'call-1' }],
    });
    await expect(
      service.turn(
        as(ada),
        { conversationId: id, approvedToolCallIds: ['call-9'] },
        reply('x'),
      ),
    ).rejects.toMatchObject({ status: 400 });
    let read = 0;
    await service.turn(
      as(ada),
      { conversationId: id, approvedToolCallIds: ['call-1'] },
      reply('Restarted.', (dto) => (read = dto.messages.length)),
    );
    expect(read).toBe(2);
    await expect(
      service.turn(
        as(ada),
        { conversationId: id, approvedToolCallIds: ['call-1'] },
        reply('x'),
      ),
    ).rejects.toMatchObject({ response: { code: 'NOTHING_TO_CONFIRM' } });
  });

  it('keeps the question when the answer failed, and lets it be asked again', async () => {
    const { id } = await service.create(as(ada));
    await expect(
      service.turn(as(ada), { conversationId: id, ...says('hello') }, () =>
        Promise.reject(new Error('no model')),
      ),
    ).rejects.toThrow('no model');
    expect(await service.get(as(ada), id)).toMatchObject({
      answering: false,
      messages: [{ content: 'hello' }],
    });
  });
});
