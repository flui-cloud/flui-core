jest.mock('@kubernetes/client-node', () => ({}));

import {
  K3sMasterConfig,
  K3sScriptService,
  K3sWorkerConfig,
} from './k3s-script.service';

const node = {
  clusterId: 'c1',
  clusterName: 'lab',
  instanceId: 'lab-1',
  instanceName: 'lab-1',
  provider: 'hetzner',
  k3sToken: 'server-token',
};
const master: K3sMasterConfig = node;
const worker: K3sWorkerConfig = { ...node, masterIp: '10.0.0.2' };
const DROP_IN = '/etc/rancher/k3s/config.yaml.d/20-flui-agent-token.yaml';

/**
 * The boot script downloads the installer of whatever release is in force. The
 * first server must know the workers' token even when that installer has never
 * heard of it, so the boot script itself leaves it where K3s reads it.
 */
describe('the token workers join with, in a boot script', () => {
  const service = new K3sScriptService();

  it('is known to the first server before any downloaded script runs', async () => {
    const script = await service.generateMasterScript({
      ...master,
      k3sAgentToken: 'agent-token',
    });
    expect(script).toContain("export K3S_TOKEN='server-token'");
    expect(script).toContain("export K3S_AGENT_TOKEN='agent-token'");
    expect(script.indexOf(DROP_IN)).toBeGreaterThan(-1);
    expect(script.indexOf(DROP_IN)).toBeLessThan(script.indexOf('curl -fsSL'));
  });

  it('is not set up for a cluster that has none, and one left by an earlier cluster is removed', async () => {
    const without = await service.generateMasterScript(master);
    expect(without).not.toMatch(/K3S_AGENT_TOKEN/);
    expect(without).toContain(`rm -f ${DROP_IN}`);
    expect(
      await service.generateMasterScript({
        ...master,
        k3sAgentToken: undefined,
      }),
    ).toBe(without);
    const joining = await service.generateWorkerScript(worker);
    expect(joining).not.toMatch(/K3S_AGENT_TOKEN/);
    expect(joining).toContain(`rm -f ${DROP_IN}`);
  });

  it('is known to a server that joins the first one', async () => {
    const script = await service.generateWorkerScript({
      ...worker,
      k3sRole: 'server',
      k3sAgentToken: 'agent-token',
    });
    expect(script).toContain("export K3S_TOKEN='server-token'");
    expect(script).toContain(DROP_IN);
  });

  it('is left out of a server bought to join later, which is told by Flui', async () => {
    const script = await service.generateWorkerScript({
      ...worker,
      k3sRole: 'server',
      joinLater: true,
      k3sAgentToken: 'agent-token',
    });
    expect(script).not.toContain("'agent-token'");
  });

  it('is never set up on a worker, which only joins with it', async () => {
    const script = await service.generateWorkerScript({
      ...worker,
      k3sToken: 'agent-token',
      k3sAgentToken: 'agent-token',
    });
    expect(script).toContain("export K3S_TOKEN='agent-token'");
    // K3s refuses to start an agent that finds a server's setting there.
    expect(script).toContain(`rm -f ${DROP_IN}`);
    expect(script.indexOf(DROP_IN)).toBeLessThan(script.indexOf('curl -fsSL'));
    expect(script).not.toContain(`> ${DROP_IN}`);
  });
});
