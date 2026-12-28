import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENT_TOKEN_SETUP, joinTokensOf } from './join-tokens.util';

const open = (sealed: string) => sealed.replace('sealed:', '');

describe('the token a server joins with', () => {
  const old = { k3sTokenEncrypted: 'sealed:server' };
  const recent = { ...old, k3sAgentTokenEncrypted: 'sealed:agent' };

  it('is the only one there is, on a cluster made before workers had their own', () => {
    expect(joinTokensOf(old, 'agent', open)).toEqual({ k3sToken: 'server' });
    expect(joinTokensOf(old, 'server', open)).toEqual({ k3sToken: 'server' });
    expect(
      joinTokensOf({ ...old, k3sAgentTokenEncrypted: null }, 'agent', open),
    ).toEqual({ k3sToken: 'server' });
  });

  it('never lets a worker see the one that adds servers', () => {
    expect(joinTokensOf(recent, 'agent', open)).toEqual({ k3sToken: 'agent' });
  });

  it('gives a server both, so it accepts the same workers as the others', () => {
    expect(joinTokensOf(recent, 'server', open)).toEqual({
      k3sToken: 'server',
      k3sAgentToken: 'agent',
    });
  });
});

describe('AGENT_TOKEN_SETUP', () => {
  it('leaves K3s a file only root can read, holding the token as it is', () => {
    const root = mkdtempSync(join(tmpdir(), 'agent-token-'));
    execFileSync('bash', [
      '-euo',
      'pipefail',
      '-c',
      `export K3S_AGENT_TOKEN='aB-_@.+:=9'\n${AGENT_TOKEN_SETUP.replaceAll('/etc/rancher', root)}`,
    ]);
    const file = `${root}/k3s/config.yaml.d/20-flui-agent-token.yaml`;
    expect(readFileSync(file, 'utf8')).toBe('agent-token: "aB-_@.+:=9"\n');
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });
});
