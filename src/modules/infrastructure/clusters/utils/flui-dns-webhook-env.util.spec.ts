jest.mock('@kubernetes/client-node', () => ({}));

import {
  K3sMasterConfig,
  K3sScriptService,
} from '../services/k3s-script.service';

const lab: K3sMasterConfig = {
  clusterId: 'c1',
  clusterName: 'lab',
  instanceId: 'lab-1',
  instanceName: 'lab-1',
  provider: 'hetzner',
  k3sToken: 'token',
};
const LINE = "export INSTALL_FLUI_DNS_WEBHOOK='true'\n";

describe('the DNS webhook of Flui, in the boot script of a new cluster', () => {
  const service = new K3sScriptService();
  const before = process.env.FLUI_DNS_WEBHOOK_CLUSTER;

  afterEach(() => {
    if (before === undefined) delete process.env.FLUI_DNS_WEBHOOK_CLUSTER;
    else process.env.FLUI_DNS_WEBHOOK_CLUSTER = before;
  });

  it('is asked for on the chosen cluster only, and leaves every other script as it was', async () => {
    delete process.env.FLUI_DNS_WEBHOOK_CLUSTER;
    const plain = await service.generateMasterScript(lab);
    expect(plain).not.toContain('FLUI_DNS_WEBHOOK');

    process.env.FLUI_DNS_WEBHOOK_CLUSTER = 'another';
    expect(await service.generateMasterScript(lab)).toBe(plain);

    process.env.FLUI_DNS_WEBHOOK_CLUSTER = '';
    expect(await service.generateMasterScript(lab)).toBe(plain);

    process.env.FLUI_DNS_WEBHOOK_CLUSTER = 'lab';
    const chosen = await service.generateMasterScript(lab);
    expect(chosen).toContain(LINE);
    expect(chosen.replace(LINE, '')).toBe(plain);
  });
});
