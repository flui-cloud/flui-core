import { planFor, rescueNames } from './rescue-name-servers';

const PUBLIC = {
  source: 'addresses' as const,
  servers: ['9.9.9.10', '1.1.1.1'],
};

/** A cluster that answers what the test says, by what each script does. */
function cluster(
  over: Partial<Record<'change' | 'others' | 'other' | 'again', string>> = {},
) {
  const ran: string[] = [];
  const said = {
    change: 'CHANGED',
    others: 'SERVER w-1 ready\nANSWERS',
    other: 'CHANGED',
    again: 'NAMES yes',
    ...over,
  };
  const on = async (script: string) => {
    const what = script.includes('create -f -')
      ? 'other'
      : script.includes('rollout restart')
        ? 'again'
        : script.includes('get nodes')
          ? 'others'
          : 'change';
    ran.push(what);
    return said[what];
  };
  return { on, ran };
}

describe('the rescue of the name servers, over SSH', () => {
  it('changes this server, then the others, then the DNS of the cluster', async () => {
    const { on, ran } = cluster();
    expect(await rescueNames(on, PUBLIC, () => undefined)).toEqual({
      names: true,
      left: [],
    });
    expect(ran).toEqual(['change', 'others', 'other', 'again']);
  });

  it('only starts the DNS again when the servers find names', async () => {
    const { on, ran } = cluster();
    await rescueNames(on, null, () => undefined);
    expect(ran).toEqual(['others', 'again']);
  });

  it('stops when this server went back', async () => {
    const { on, ran } = cluster({
      change: 'BACK ghcr.io stopped being found',
    });
    await expect(rescueNames(on, PUBLIC, () => undefined)).rejects.toThrow(
      'ghcr.io stopped being found',
    );
    expect(ran).toEqual(['change']);
  });

  it('says what is left when the cluster does not answer yet', async () => {
    const { on, ran } = cluster({ others: 'SILENT' });
    const went = await rescueNames(on, PUBLIC, () => undefined);
    expect(went.names).toBe(false);
    expect(went.left[0]).toContain('restore --to quad9-cloudflare');
    expect(ran).toEqual(['change', 'others']);
  });

  it('names the servers that keep what they had', async () => {
    const { on } = cluster({
      others: 'SERVER w-1 ready\nSERVER w-2 away\nANSWERS',
      other: '',
    });
    const went = await rescueNames(on, PUBLIC, () => undefined);
    expect(went.left.join(' ')).toMatch(/w-1 keeps.*w-2 does not answer/);
  });

  it('goes ahead with what somebody asked for even when names are found', () => {
    const fine = { now: [{ address: '9.9.9.10', answers: true }] };
    const look = { ...fine, earlier: [], standard: [], cluster: true };
    expect(planFor(look, null)).toEqual({ kind: 'fine' });
    expect(planFor(look, PUBLIC)).toEqual({ kind: 'asked', choice: PUBLIC });
  });
});
