import { BadRequestException } from '@nestjs/common';
import { SshAccessService } from './ssh-access.service';
import { SSH_MARK } from './ssh-access.scripts';
import {
  NodeStatus,
  NodeType,
} from '../infrastructure/clusters/entities/cluster-node.entity';

const KEY =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIC9aIpxssrUm25bmCv1xBXTX9smZLjqcOVpB0tm9bOqY person@laptop';

const node = (
  serverName: string,
  ipAddress: string,
  nodeType = NodeType.WORKER,
) => ({
  id: serverName,
  serverName,
  ipAddress,
  nodeType,
  status: NodeStatus.READY,
  metadata: {},
});

const cluster = {
  id: '9cd4eeec-be6f-4bd5-a135-cce4df09ba41',
  name: 'own',
  provider: 'byos',
  metadata: {},
  nodes: [
    node('own-worker', '203.0.113.6'),
    node('own-master', '203.0.113.5', NodeType.MASTER),
  ],
};

const read = (body: string) =>
  `${SSH_MARK.readStart}\n${body}\n${SSH_MARK.readEnd}\n`;

type Reply = string | Error;

function setup(replies: (host: string, script: string) => Reply) {
  const calls: { host: string; script: string }[] = [];
  const hostCommand = {
    run: jest.fn((target: { host: string }, script: string) => {
      calls.push({ host: target.host, script });
      const reply = replies(target.host, script);
      return reply instanceof Error
        ? Promise.reject(reply)
        : Promise.resolve(reply);
    }),
  };
  const clusters = { findOne: jest.fn().mockResolvedValue(cluster) };
  const service = new SshAccessService(clusters as never, hostCommand as never);
  return { service, calls };
}

const isRead = (s: string) => s.includes(`echo ${SSH_MARK.readStart}`);
const isConfirm = (s: string) => s.includes(`echo ${SSH_MARK.confirmed}`);

describe('the SSH door of a cluster', () => {
  it('reads every server, master first, and names those without a personal key', async () => {
    const { service } = setup((host) =>
      host === '203.0.113.5'
        ? read(`password on\nroot yes\nkey ${KEY}`)
        : read('password off\nroot prohibit-password\npolicy present'),
    );
    const view = await service.view(cluster.id);
    expect(view.ownServers).toBe(true);
    expect(view.passwordLogin).toBe('mixed');
    expect(view.nodes.map((n) => n.name)).toEqual(['own-master', 'own-worker']);
    expect(view.nodes[0].personalKeys).toEqual([
      expect.objectContaining({ comment: 'person@laptop', usable: true }),
    ]);
    expect(view.withoutPersonalKey).toEqual(['own-worker']);
    expect(view.nodes[0]).toEqual(
      expect.objectContaining({
        address: '203.0.113.5',
        port: 22,
        user: 'root',
      }),
    );
  });

  it('names the servers open to everyone where no personal key has logged in yet', async () => {
    const fp = 'SHA256:H073C8ENGqC+UpXLud4YMkYDn0zVvLE0uRn9uDtzzJA';
    const { service } = setup((host) =>
      host === '203.0.113.5'
        ? read(`password on\nkey ${KEY}\nlogin 1797100500 ${fp}`)
        : read(`password on\nkey ${KEY}`),
    );
    const view = await service.view(cluster.id);
    expect(view.nodes[0].personalKeys[0].lastLogin).toBe(
      new Date(1_797_100_500_000).toISOString(),
    );
    expect(view.keyNotTried).toEqual(['own-worker']);
  });

  it('does not ask to try a key where SSH answers only Flui’s control', async () => {
    const { service } = setup(() =>
      read(`password on\nkey ${KEY}\nssh through-control`),
    );
    expect((await service.view(cluster.id)).keyNotTried).toEqual([]);
  });

  it('shows a server it cannot reach without failing the others', async () => {
    const { service } = setup((host) =>
      host === '203.0.113.6'
        ? new Error('connect ETIMEDOUT')
        : read('password off'),
    );
    const view = await service.view(cluster.id);
    expect(view.nodes[1]).toEqual(
      expect.objectContaining({
        reachable: false,
        problem: 'Flui could not reach this server over SSH.',
      }),
    );
    expect(view.passwordLogin).toBe('mixed');
    expect(view.withoutPersonalKey).toEqual(['own-master']);
  });
});

describe('who reaches SSH on a server the person brought', () => {
  it('reads it from the live firewall, server by server', async () => {
    const { service } = setup((host) =>
      read(
        host === '203.0.113.5'
          ? 'password off\nssh through-control'
          : 'password off',
      ),
    );
    const view = await service.view(cluster.id);
    expect(view.nodes.map((n) => n.sshFrom)).toEqual(['flui-only', 'everyone']);
  });

  it('says nothing for a server it cannot read', async () => {
    const { service } = setup(() => new Error('connect ETIMEDOUT'));
    const view = await service.view(cluster.id);
    expect(view.nodes.some((n) => n.sshFrom)).toBe(false);
  });
});

describe('turning password login off', () => {
  it('is refused while a server accepts no personal key, unless the console is enough', async () => {
    const masterRead = `password on\nkey ${KEY}`;
    const { service, calls } = setup((host, script) => {
      if (!isRead(script))
        return `${SSH_MARK.applied}\n${SSH_MARK.done}\n${SSH_MARK.confirmed}`;
      return read(host === '203.0.113.5' ? masterRead : 'password on');
    });
    await expect(service.setPasswordLogin(cluster.id, false)).rejects.toThrow(
      /own-worker accepts no personal key/,
    );
    expect(calls.every((c) => isRead(c.script))).toBe(true);

    const result = await service.setPasswordLogin(cluster.id, false, {
      withoutPersonalKey: true,
    });
    expect(result.nodes.map((n) => n.outcome)).toEqual(['changed', 'changed']);
  });

  it('is refused while no personal key has logged in, unless the person turns them off untried', async () => {
    const { service, calls } = setup((_host, script) =>
      isRead(script)
        ? read(`password on\nkey ${KEY}`)
        : `${SSH_MARK.applied}\n${SSH_MARK.done}\n${SSH_MARK.confirmed}`,
    );
    await expect(service.setPasswordLogin(cluster.id, false)).rejects.toThrow(
      /No personal key has logged in to own-master, own-worker yet/,
    );
    expect(calls.every((c) => isRead(c.script))).toBe(true);

    const result = await service.setPasswordLogin(cluster.id, false, {
      withoutTriedKey: true,
    });
    expect(result.nodes.map((n) => n.outcome)).toEqual(['changed', 'changed']);
  });

  it('turns passwords off once the key has logged in on every server', async () => {
    const fp = 'SHA256:H073C8ENGqC+UpXLud4YMkYDn0zVvLE0uRn9uDtzzJA';
    const { service } = setup((_host, script) =>
      isRead(script)
        ? read(`password on\nkey ${KEY}\nlogin 1797100500 ${fp}`)
        : `${SSH_MARK.applied}\n${SSH_MARK.done}\n${SSH_MARK.confirmed}`,
    );
    const result = await service.setPasswordLogin(cluster.id, false);
    expect(result.nodes.map((n) => n.outcome)).toEqual(['changed', 'changed']);
  });

  it('logs in again on a new connection to confirm each server', async () => {
    const { service, calls } = setup((_host, script) =>
      isConfirm(script)
        ? SSH_MARK.confirmed
        : `${SSH_MARK.applied}\n${SSH_MARK.done}`,
    );
    await service.setPasswordLogin(cluster.id, false, {
      withoutPersonalKey: true,
    });
    expect(calls.map((c) => [c.host, isConfirm(c.script)])).toEqual([
      ['203.0.113.5', false],
      ['203.0.113.5', true],
      ['203.0.113.6', false],
      ['203.0.113.6', true],
    ]);
  });

  it('reports a server Flui could not get back into as undoing the change on its own', async () => {
    const answer = (script: string) =>
      isConfirm(script)
        ? SSH_MARK.confirmed
        : `${SSH_MARK.applied}\n${SSH_MARK.done}`;
    const { service } = setup((host, script) =>
      isConfirm(script) && host === '203.0.113.6'
        ? new Error('Permission denied')
        : answer(script),
    );
    const { nodes } = await service.setPasswordLogin(cluster.id, false, {
      withoutPersonalKey: true,
    });
    expect(nodes[0].outcome).toBe('changed');
    expect(nodes[1]).toEqual({
      name: 'own-worker',
      outcome: 'failed',
      problem:
        'Flui could not log in again after the change, so the server puts its previous setting back within 3 minutes.',
    });
  });

  it('does not confirm a server that changed nothing, and explains one that refused', async () => {
    const { service, calls } = setup((host) =>
      host === '203.0.113.5'
        ? `${SSH_MARK.unchanged}\n${SSH_MARK.done}`
        : SSH_MARK.noDropIns,
    );
    const { nodes } = await service.setPasswordLogin(cluster.id, false, {
      withoutPersonalKey: true,
    });
    expect(nodes.map((n) => n.outcome)).toEqual(['unchanged', 'failed']);
    expect(nodes[1].problem).toMatch(
      /does not read \/etc\/ssh\/sshd_config\.d/,
    );
    expect(calls.some((c) => isConfirm(c.script))).toBe(false);
  });
});

describe('adding a personal key', () => {
  it('refuses a key that is not one before reaching any server', async () => {
    const { service, calls } = setup(() => '');
    await expect(
      service.addKey(cluster.id, 'not a key'),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(calls).toEqual([]);
  });

  it('adds it on every server and gives its fingerprint', async () => {
    const { service, calls } = setup((host) =>
      host === '203.0.113.5'
        ? `${SSH_MARK.applied}\n${SSH_MARK.done}`
        : `${SSH_MARK.unchanged}\n${SSH_MARK.done}`,
    );
    const result = await service.addKey(cluster.id, KEY);
    expect(result.fingerprint).toBe(
      'SHA256:H073C8ENGqC+UpXLud4YMkYDn0zVvLE0uRn9uDtzzJA',
    );
    expect(result.nodes.map((n) => n.outcome)).toEqual([
      'changed',
      'unchanged',
    ]);
    expect(calls[0].script).not.toContain('person@laptop');
  });
});
