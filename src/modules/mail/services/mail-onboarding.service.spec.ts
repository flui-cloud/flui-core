import { AddressInfo, createServer, Server } from 'node:net';
import { MailOnboardingService } from './mail-onboarding.service';

jest.mock('@kubernetes/client-node', () => ({}));

/** Answers like a mail server; `offers` is what it says it can do. */
function mailServer(offers: string, signIn: string) {
  const server: Server = createServer((socket) => {
    socket.write('220 relay.test ESMTP\r\n');
    socket.on('error', () => undefined);
    socket.on('data', (data) => {
      const line = data.toString();
      if (line.startsWith('EHLO')) socket.write(`250-relay.test\r\n${offers}`);
      else if (line.startsWith('AUTH')) socket.write(`${signIn}\r\n`);
      else socket.write('250 ok\r\n');
    });
  });
  return new Promise<Server>((ready) =>
    server.listen(0, '127.0.0.1', () => ready(server)),
  );
}

describe('connecting a mail relay', () => {
  let server: Server | undefined;
  afterEach(() => server?.close());

  const connecting = (config: object, stored: object[] = []) => {
    const upsert = jest.fn(async () => {
      throw new Error('kept');
    });
    const service = new MailOnboardingService(
      { upsert, inScope: async () => stored } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const done = service.connect({
      provider: 'smtp',
      scope: 'transactional',
      secret: 'hunter2',
      config,
    });
    return { done, upsert };
  };
  const portOf = (one: Server) => (one.address() as AddressInfo).port;

  it('keeps one that lets Flui in, with the settings it already had', async () => {
    server = await mailServer('250 AUTH PLAIN\r\n', '235 welcome');
    const config = { host: '127.0.0.1', port: portOf(server) };
    const { done } = connecting({ username: 'flui' }, [
      { provider: 'smtp', config },
    ]);
    await expect(done).rejects.toThrow('kept');
  });

  it('turns down one that refuses the password, and keeps nothing', async () => {
    server = await mailServer('250 AUTH PLAIN\r\n', '535 5.7.8 wrong');
    const { done, upsert } = connecting({
      host: '127.0.0.1',
      port: portOf(server),
      username: 'flui',
    });
    await expect(done).rejects.toThrow(
      /did not accept this username and password.*5\.7\.8/,
    );
    expect(upsert).not.toHaveBeenCalled();
  });

  it('asks which one it is', async () => {
    await expect(connecting({}).done).rejects.toThrow('Name the mail server');
  });

  it('turns down one that does not answer', async () => {
    server = await mailServer('', '');
    const port = portOf(server);
    server.close();
    const { done, upsert } = connecting({ host: '127.0.0.1', port });
    await expect(done).rejects.toThrow(
      `Flui could not reach the mail server at 127.0.0.1:${port}`,
    );
    expect(upsert).not.toHaveBeenCalled();
  });
});
