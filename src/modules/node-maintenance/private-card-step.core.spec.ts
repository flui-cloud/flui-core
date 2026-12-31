import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { nodeBaselineScript } from './node-maintenance.scripts';
import { PRIVATE_CARD_STEP } from './private-card-step.core';

/** As Flui wrote it on OVH servers until 0.18. */
const OLD_PLAN = `network:
  version: 2
  ethernets:
    ens7:
      dhcp4: true
      dhcp4-overrides:
        use-routes: false
        use-dns: false
      accept-ra: false
      optional: true
`;

describe('the step that keeps the name of the private card', () => {
  let dir: string;
  let plan: string;

  const run = () =>
    execFileSync(
      'sh',
      [
        '-c',
        `set -u\nlog() { echo "$*"; }\nnetplan() { :; }\n${PRIVATE_CARD_STEP}`,
      ],
      {
        env: {
          ...process.env,
          FLUI_CARD_PLAN: plan,
          FLUI_CARD_NET: join(dir, 'net'),
        },
      },
    ).toString();

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'flui-card-step-'));
    plan = join(dir, 'private.yaml');
    mkdirSync(join(dir, 'net/ens7'), { recursive: true });
    writeFileSync(join(dir, 'net/ens7/address'), 'fa:16:3e:00:00:07\n');
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('ties the card to its hardware address and keeps the rest', () => {
    writeFileSync(plan, OLD_PLAN);
    expect(run()).toContain('keeps its card');
    expect(load(readFileSync(plan, 'utf8'))).toEqual({
      network: {
        version: 2,
        ethernets: {
          'flui-private': {
            match: { macaddress: 'fa:16:3e:00:00:07' },
            'set-name': 'ens7',
            dhcp4: true,
            'dhcp4-overrides': { 'use-routes': false, 'use-dns': false },
            'accept-ra': false,
            optional: true,
            routes: [{ to: '::/0', type: 'unreachable', metric: 1 }],
          },
        },
      },
    });
  });

  it('writes it once', () => {
    writeFileSync(plan, OLD_PLAN);
    run();
    const written = readFileSync(plan, 'utf8');
    expect(run()).toBe('');
    expect(readFileSync(plan, 'utf8')).toBe(written);
  });

  it('leaves the file alone when the card already has another name', () => {
    writeFileSync(plan, OLD_PLAN.replace('ens7', 'ens9'));
    expect(run()).toBe('');
    expect(readFileSync(plan, 'utf8')).toContain('ens9:');
  });

  it('does nothing on the servers of other providers', () => {
    expect(run()).toBe('');
    expect(nodeBaselineScript()).toContain(PRIVATE_CARD_STEP);
  });
});
