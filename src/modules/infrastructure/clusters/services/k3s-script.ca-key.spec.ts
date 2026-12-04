jest.mock('@kubernetes/client-node', () => ({}));

import { K3sScriptService } from './k3s-script.service';

const base = {
  clusterId: 'c1',
  clusterName: 'wc',
  k3sToken: 't',
  instanceId: 'wc-master',
  instanceName: 'wc-master',
  provider: 'hetzner',
  caPublicKey: 'ssh-ed25519 CA-PUBLIC',
  caPrivateKey: '-----BEGIN OPENSSH PRIVATE KEY-----CA-PRIVATE',
};

describe('the SSH CA key in a master boot script', () => {
  it('never reaches a workload master, whose user-data any pod on it can read', async () => {
    const script = await new K3sScriptService().generateMasterScript(base);
    expect(script).not.toContain('CA-PRIVATE');
    expect(script).toContain("export SSH_CA_PRIVATE_KEY=''");
    expect(script).toContain('CA-PUBLIC');
  });
});

describe('how a new node is first reached', () => {
  it('trusts the CA before it downloads anything, and is given no plain key', async () => {
    const service = new K3sScriptService();
    for (const script of [
      await service.generateMasterScript(base),
      await service.generateWorkerScript({ ...base, masterIp: '10.0.0.2' }),
    ]) {
      const trust = script.indexOf('> /etc/ssh/trusted_user_ca_keys');
      expect(trust).toBeGreaterThan(-1);
      expect(trust).toBeLessThan(script.indexOf('curl -fsSL'));
      expect(script).not.toContain('authorized_keys');
    }
  });
});
