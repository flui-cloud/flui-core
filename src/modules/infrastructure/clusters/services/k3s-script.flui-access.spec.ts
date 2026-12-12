jest.mock('@kubernetes/client-node', () => ({}));

import { K3sScriptService } from './k3s-script.service';

const jailOf = (script: string): string => {
  const b64 =
    /echo '([A-Za-z0-9+/=]+)' \| base64 -d > \/etc\/fail2ban\/jail\.d\/flui-trusted\.local/.exec(
      script,
    )?.[1];
  return b64 ? Buffer.from(b64, 'base64').toString('utf-8') : '';
};

const base = {
  clusterId: 'c1',
  clusterName: 'wc',
  k3sToken: 't',
  instanceId: 'wc-master',
  instanceName: 'wc-master',
  provider: 'hetzner',
};

describe('the addresses a node boots with as never banned', () => {
  it('are written on the master before fail2ban can be installed', async () => {
    const script = await new K3sScriptService().generateMasterScript({
      ...base,
      fluiAccessSources: ['10.250.0.1', '198.51.100.7'],
    });
    expect(jailOf(script)).toContain(
      'ignoreip = 127.0.0.1/8 ::1 10.250.0.1 198.51.100.7',
    );
    expect(script.indexOf('flui-trusted.local')).toBeLessThan(
      script.indexOf('Downloading k3s-master-init.sh'),
    );
  });

  it('are written on a worker too', async () => {
    const script = await new K3sScriptService().generateWorkerScript({
      ...base,
      instanceId: 'wc-worker-1',
      instanceName: 'wc-worker-1',
      masterIp: '10.0.1.2',
      fluiAccessSources: ['10.250.0.1'],
    });
    expect(jailOf(script)).toContain('ignoreip = 127.0.0.1/8 ::1 10.250.0.1');
  });

  it('leave the script as it was when the control cannot be named', async () => {
    const script = await new K3sScriptService().generateMasterScript(base);
    expect(script).not.toContain('flui-trusted.local');
  });
});
