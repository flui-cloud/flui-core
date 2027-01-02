import { AddressInfo, createServer, Server } from 'node:net';
import { NodemailerTransport, staysInside } from './nodemailer-transport';

/** A relay that talks in clear only, and keeps what it was told. */
function plainRelay() {
  const heard: string[] = [];
  const server: Server = createServer((socket) => {
    let inBody = false;
    const say = (line: string) => socket.write(`${line}\r\n`);
    say('220 relay.test ESMTP');
    socket.on('data', (data) => {
      for (const line of data.toString().split('\r\n').filter(Boolean)) {
        heard.push(line);
        if (inBody) {
          if (line === '.') {
            inBody = false;
            say('250 2.0.0 kept as 42');
          }
        } else if (line.startsWith('EHLO')) {
          say('250-relay.test');
          say('250 AUTH PLAIN LOGIN');
        } else if (line === 'STARTTLS') say('502 5.5.1 not here');
        else if (line.startsWith('AUTH')) say('235 2.7.0 welcome');
        else if (line.includes('gone@')) say('550 5.1.1 no such user');
        else if (line === 'DATA') {
          inBody = true;
          say('354 go on');
        } else if (line === 'QUIT') socket.end('221 bye\r\n');
        else say('250 ok');
      }
    });
    socket.on('error', () => undefined);
  });
  return new Promise<{ heard: string[]; port: number; server: Server }>((ok) =>
    server.listen(0, '127.0.0.1', () =>
      ok({ heard, port: (server.address() as AddressInfo).port, server }),
    ),
  );
}

const message = (...to: string[]) => ({
  from: { email: 'flui@example.com' },
  to: to.map((email) => ({ email })),
  subject: 'Hello',
  text: 'Hello',
  headers: {},
});

describe('a mail relay', () => {
  let relay: Awaited<ReturnType<typeof plainRelay>>;

  beforeEach(async () => {
    relay = await plainRelay();
  });
  afterEach(() => relay.server.close());

  const through = (host: string, settings = {}) =>
    new NodemailerTransport({ host, port: relay.port, ...settings });
  const signedIn = { username: 'flui', password: 'hunter2' };

  it('is never given the password in clear over the internet', async () => {
    const transport = through('127.0.0.1', { ...signedIn, encrypted: true });
    await expect(transport.send(message('ada@example.com'))).rejects.toThrow(
      /TLS/,
    );
    expect(relay.heard.filter((line) => line.startsWith('AUTH'))).toEqual([]);
  });

  it.each([
    ['smtp.example.com', false],
    ['203.0.113.9', false],
    ['2001:db8::1', false],
    ['relay.mail.svc.cluster.local', true],
    ['mailpit', true],
    ['10.0.0.9', true],
  ])('at %s is inside: %s', (host, inside) => {
    expect(staysInside(host)).toBe(inside);
  });

  it('may talk in clear inside the cluster', async () => {
    const sent = await through('127.0.0.1', signedIn).send(
      message('ada@example.com'),
    );
    expect(sent.accepted).toEqual(['ada@example.com']);
  });

  it('says which addresses it turned down, and why', async () => {
    const sent = await through('127.0.0.1').send(
      message('ada@example.com', 'gone@example.com'),
    );
    expect(sent.accepted).toEqual(['ada@example.com']);
    expect(sent.rejected).toEqual([
      expect.objectContaining({ recipient: 'gone@example.com', code: 550 }),
    ]);
  });
});
