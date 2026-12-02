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
