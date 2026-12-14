import {
  TrialInstallNeed,
  TrialRoom,
  sizeOf,
  trialFitRefusal,
} from './sandbox-install-fit';

const MI = 1024 * 1024;

const emptyRoom = (over: Partial<TrialRoom> = {}): TrialRoom => ({
  cpuRequest: { hard: '100m', used: '0' },
  cpuLimit: { hard: '1500m', used: '0' },
  memoryRequest: { hard: '256Mi', used: '0' },
  memoryLimit: { hard: '1Gi', used: '0' },
  storage: { hard: '8Gi', used: '0' },
  pods: { hard: '12', used: '0' },
  volumes: { hard: '8', used: '0' },
  volumeMax: '8Gi',
  ...over,
});

const need = (over: Partial<TrialInstallNeed> = {}): TrialInstallNeed => ({
  name: 'Umami',
  volumes: [{ name: 'data', size: '1Gi' }],
  copies: 2,
  memoryFloor: 512 * MI,
  ...over,
});

describe('whether a catalog install fits a guest trial space', () => {
  it('lets an install that fits through', () => {
    expect(trialFitRefusal(need(), emptyRoom())).toBeNull();
  });

  it('refuses a volume larger than the trial allows, and says where it runs instead', () => {
    expect(
      trialFitRefusal(
        need({
          name: 'code-server',
          volumes: [{ name: 'home', size: '10Gi' }],
        }),
        emptyRoom(),
      ),
    ).toBe(
      'code-server needs a 10 GiB volume, and a volume in the trial holds at most 8 GiB, so it cannot be installed here. It runs on your own Flui installation.',
    );
  });

  it('tells the storage left when the space is partly used', () => {
    expect(
      trialFitRefusal(
        need({ volumes: [{ name: 'data', size: '2Gi' }] }),
        emptyRoom({ storage: { hard: '8Gi', used: '7Gi' } }),
      ),
    ).toBe(
      'Umami needs 2 GiB of storage, and your trial space has 1 GiB left of 8 GiB. Remove an application you no longer need to make room.',
    );
  });

  it('does not suggest removing anything when even an empty space is too small', () => {
    const message = trialFitRefusal(
      need({
        volumes: [
          { name: 'a', size: '6Gi' },
          { name: 'b', size: '6Gi' },
        ],
      }),
      emptyRoom(),
    );
    expect(message).toContain('the trial allows 8 GiB in all');
    expect(message).not.toContain('Remove');
  });

  it('counts the volumes and copies left', () => {
    expect(
      trialFitRefusal(need(), emptyRoom({ volumes: { hard: '8', used: '8' } })),
    ).toContain(
      'needs 1 volume, and your trial space has room for 0 more of 8',
    );
    expect(
      trialFitRefusal(need(), emptyRoom({ pods: { hard: '12', used: '11' } })),
    ).toContain(
      'starts 2 copies, and your trial space has room for 1 more of 12',
    );
  });

  it('refuses when the memory left is below what the app says it needs', () => {
    expect(
      trialFitRefusal(
        need(),
        emptyRoom({ memoryLimit: { hard: '1Gi', used: '853Mi' } }),
      ),
    ).toBe(
      'Umami needs at least 512 MiB of memory, and your trial space has 171 MiB left of 1 GiB. Remove an application you no longer need to make room.',
    );
  });

  it('refuses when the CPU the space guarantees is all held, as the quota would', () => {
    expect(
      trialFitRefusal(
        need(),
        emptyRoom({ cpuRequest: { hard: '100m', used: '100m' } }),
      ),
    ).toBe(
      'Your applications already hold all the CPU your trial space guarantees (100m CPU), so Umami would not start. Remove an application you no longer need to make room.',
    );
  });

  it('still refuses what can never fit when the use of the space is unknown', () => {
    const unknown = emptyRoom({
      storage: { hard: '8Gi', used: null },
      memoryLimit: { hard: '1Gi', used: null },
      cpuRequest: { hard: '100m', used: null },
    });
    expect(trialFitRefusal(need(), unknown)).toBeNull();
    expect(
      trialFitRefusal(
        need({ volumes: [{ name: 'home', size: '10Gi' }] }),
        unknown,
      ),
    ).toContain('holds at most 8 GiB');
  });

  it('says sizes the way a person reads them', () => {
    expect(sizeOf(10 * 1024 * MI)).toBe('10 GiB');
    expect(sizeOf(1536 * MI)).toBe('1.5 GiB');
    expect(sizeOf(171 * MI)).toBe('171 MiB');
  });
});
