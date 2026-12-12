import { NodeType } from '../entities/cluster-node.entity';
import {
  givenBackMessage,
  OwnServerGiveBackService,
  OwnServerGiveBackStopped,
} from './own-server-give-back.service';
import { GIVE_BACK_MARK } from '../utils/own-server-give-back';

const node = (
  id: string,
  nodeType: NodeType,
  extra: Record<string, unknown> = {},
) => ({
  id,
  serverName: id,
  nodeType,
  ipAddress: `${id}.example`,
  metadata: {},
  ...extra,
});

function build(outputs: Record<string, string | Error>) {
  const nodes = { remove: jest.fn().mockResolvedValue(undefined) };
  const ran: Array<{ host: string; user: string; command: string }> = [];
  const hostCommand = {
    run: jest.fn(async (t: { host: string; user: string }, command: string) => {
      ran.push({ host: t.host, user: t.user, command });
      const out = outputs[t.host];
      if (out instanceof Error) throw out;
      return out ?? GIVE_BACK_MARK.done;
    }),
  };
  const billing = {
    closeNodeIntervals: jest.fn().mockResolvedValue(undefined),
  };
  const service = new OwnServerGiveBackService(
    nodes as never,
    hostCommand as never,
    billing as never,
  );
  return { service, nodes, ran, billing };
}

const cluster = (nodes: unknown[], user = 'root') =>
  ({
    id: 'c1',
    provider: 'byos',
    metadata: { byos: { host: 'master.example', user } },
    nodes,
  }) as never;

describe('OwnServerGiveBackService', () => {
  it('gives back the workers first and the master last, and lets each go once it is clear', async () => {
    const t = build({});
    const seen: string[] = [];

    const servers = await t.service.giveBack(
      cluster([
        node('master', NodeType.MASTER),
        node('w1', NodeType.WORKER),
        node('w2', NodeType.WORKER),
      ]),
      {
        force: false,
        onServer: async (s, done, total) => {
          seen.push(`${s.name} ${done}/${total}`);
        },
      },
    );

    expect(t.ran.map((r) => r.host)).toEqual([
      'w1.example',
      'w2.example',
      'master.example',
    ]);
    expect(seen).toEqual(['w1 1/3', 'w2 2/3', 'master 3/3']);
    expect(servers.every((s) => s.outcome === 'given-back')).toBe(true);
    expect(t.nodes.remove).toHaveBeenCalledTimes(3);
    expect(t.billing.closeNodeIntervals).toHaveBeenCalledTimes(3);
    expect(t.ran[0].command).toMatch(/\| base64 -d \| sh$/);
  });

  it('runs the script through sudo for a user that is not root', async () => {
    const t = build({});
    await t.service.giveBack(
      cluster([node('master', NodeType.MASTER)], 'ubuntu'),
      { force: false },
    );
    expect(t.ran[0].user).toBe('ubuntu');
    expect(t.ran[0].command).toMatch(/\| base64 -d \| sudo -n sh$/);
  });

  it('stops at the first server it cannot give back, and keeps it and the rest on the cluster', async () => {
    const t = build({ 'w1.example': new Error('connection refused') });

    const run = t.service.giveBack(
      cluster([node('master', NodeType.MASTER), node('w1', NodeType.WORKER)]),
      { force: false },
    );

    await expect(run).rejects.toBeInstanceOf(OwnServerGiveBackStopped);
    await expect(run).rejects.toThrow(/could not give back w1/);
    expect(t.ran.map((r) => r.host)).toEqual(['w1.example']);
    expect(t.nodes.remove).not.toHaveBeenCalled();
  });

  it('carries on past a server Flui can no longer get into, and names it at the end', async () => {
    const t = build({
      'w1.example': `${GIVE_BACK_MARK.incomplete} cluster-software\n`,
    });

    const servers = await t.service.giveBack(
      cluster([node('master', NodeType.MASTER), node('w1', NodeType.WORKER)]),
      { force: false },
    );

    expect(servers.map((s) => s.outcome)).toEqual(['incomplete', 'given-back']);
    expect(t.nodes.remove).toHaveBeenCalledTimes(2);
  });

  it('stops where Flui kept its way in, so deleting again can finish', async () => {
    const t = build({
      'w1.example': `${GIVE_BACK_MARK.incomplete} flui-access\n`,
    });
    await expect(
      t.service.giveBack(
        cluster([node('master', NodeType.MASTER), node('w1', NodeType.WORKER)]),
        { force: false },
      ),
    ).rejects.toBeInstanceOf(OwnServerGiveBackStopped);
    expect(t.nodes.remove).not.toHaveBeenCalled();
  });

  it('with force, carries on and names what is left to give back by hand', async () => {
    const t = build({
      'w1.example': `${GIVE_BACK_MARK.incomplete} cluster-software\n`,
    });

    const servers = await t.service.giveBack(
      cluster([node('master', NodeType.MASTER), node('w1', NodeType.WORKER)]),
      { force: true },
    );

    expect(servers.map((s) => s.outcome)).toEqual(['incomplete', 'given-back']);
    expect(t.nodes.remove).toHaveBeenCalledTimes(2);
    expect(givenBackMessage(servers)).toContain(
      'Give back by hand, with `flui cluster uninstall-command`: w1 (w1.example).',
    );
  });

  it('does not reach for a server the install command never ran on', async () => {
    const t = build({});
    const servers = await t.service.giveBack(
      cluster([
        node('master', NodeType.MASTER, {
          metadata: { byosInstall: { preparedAt: '2026-12-12T00:00:00Z' } },
        }),
      ]),
      { force: false },
    );
    expect(servers[0].outcome).toBe('never-installed');
    expect(t.ran).toEqual([]);
    expect(t.nodes.remove).toHaveBeenCalledTimes(1);
  });

  it('says when SSH there still refuses passwords, as the person chose', () => {
    expect(
      givenBackMessage([
        { name: 'm', outcome: 'given-back', passwordRuleKept: true },
      ]),
    ).toBe(
      'Cluster deleted; your server is given back. SSH there still refuses passwords, as you chose: remove /etc/ssh/sshd_config.d/00-flui.conf and reload SSH to change that.',
    );
    expect(
      givenBackMessage([
        { name: 'a', outcome: 'given-back' },
        { name: 'b', outcome: 'never-installed' },
      ]),
    ).toBe('Cluster deleted; your 2 servers are given back.');
  });
});
