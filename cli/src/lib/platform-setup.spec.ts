import { SetupState, planPlatformSetup } from './platform-setup';

const offsite = {
  id: 'd-scw',
  name: 'offsite',
  provider: 'scaleway_object_storage',
};
const local = {
  id: 'd-hz',
  name: 'local',
  provider: 'hetzner_object_storage',
};

function done(): SetupState {
  return {
    vaultRecipient: 'age1me',
    recoveryRecipient: 'age1me',
    controlProvider: 'hetzner',
    policy: {
      id: 'p1',
      enabled: true,
      recipient: 'age1me',
      destinationCount: 1,
    },
    destinations: [local, offsite],
    backupFresh: true,
  };
}

const kinds = (s: SetupState) => planPlatformSetup(s).steps.map((x) => x.kind);

describe('planPlatformSetup', () => {
  it('does nothing when everything already holds', () => {
    expect(planPlatformSetup(done())).toEqual({ steps: [] });
  });

  it('builds everything from nothing, on the destination outside the provider of the control cluster', () => {
    const plan = planPlatformSetup({
      ...done(),
      vaultRecipient: null,
      recoveryRecipient: null,
      policy: null,
      backupFresh: false,
    });
    expect(plan.steps.map((s) => s.kind)).toEqual(['init', 'create', 'run']);
    expect(plan.steps[1]).toMatchObject({ destinationId: 'd-scw' });
  });

  it('stops with the command to connect a provider when every destination sits with the control cluster', () => {
    const plan = planPlatformSetup({
      ...done(),
      policy: null,
      destinations: [local],
    });
    expect(plan.blocked?.fix).toBe(
      'flui provider connect <provider>, then flui backup quick-setup; or keep it there: flui backup platform setup --same-provider',
    );
    expect(plan.steps).toEqual([]);
  });

  it('writes at the provider of the control cluster when the person accepts it, and records that', () => {
    const plan = planPlatformSetup({
      ...done(),
      policy: null,
      destinations: [local],
      acceptSameProvider: true,
    });
    expect(plan.blocked).toBeUndefined();
    expect(plan.steps[0]).toMatchObject({
      kind: 'create',
      destinationId: 'd-hz',
      sameProvider: true,
    });
  });

  it('still prefers a destination outside the provider of the control cluster when one exists', () => {
    const plan = planPlatformSetup({
      ...done(),
      policy: null,
      acceptSameProvider: true,
    });
    expect(plan.steps[0]).toMatchObject({
      destinationId: 'd-scw',
      sameProvider: false,
    });
  });

  it('stops on a policy that writes only at the provider of the control cluster, as after a rebuild there, until the person chooses', () => {
    const rebuilt = {
      ...done(),
      policy: { ...done().policy!, destinationIds: ['d-hz'] },
    };
    expect(planPlatformSetup(rebuilt).blocked?.says).toContain(
      'writes only to hetzner',
    );
    expect(kinds({ ...rebuilt, acceptSameProvider: true })).toEqual([
      'accept-same-provider',
    ]);
    expect(
      planPlatformSetup({
        ...rebuilt,
        policy: { ...rebuilt.policy, sameProviderAccepted: true },
      }),
    ).toEqual({ steps: [] });
  });

  it('uses the destination asked for, and says so when it does not exist', () => {
    const chosen = planPlatformSetup({
      ...done(),
      policy: null,
      chosenDestination: 'local',
    });
    expect(chosen.blocked?.says).toContain('local is at hetzner');
    expect(
      planPlatformSetup({
        ...done(),
        policy: null,
        chosenDestination: 'offsite',
      }).steps[0],
    ).toMatchObject({ kind: 'create', destinationId: 'd-scw' });
    expect(
      planPlatformSetup({ ...done(), policy: null, chosenDestination: 'nope' })
        .blocked?.says,
    ).toBe('No backup destination is called nope');
  });

  it('resumes a paused policy and backs up again when the last good backup is stale', () => {
    expect(
      kinds({
        ...done(),
        policy: { ...done().policy!, enabled: false },
        backupFresh: false,
      }),
    ).toEqual(['resume', 'run']);
  });

  it('reseals to the vault key, and takes a backup the key can open', () => {
    expect(
      kinds({
        ...done(),
        policy: { ...done().policy!, recipient: 'age1other' },
      }),
    ).toEqual(['recipient', 'run']);
  });

  it('writes a recovery copy when none is recorded for the current key', () => {
    expect(kinds({ ...done(), recoveryRecipient: 'age1old' })).toEqual([
      'recovery-copy',
    ]);
  });

  it('keeps what opens the storage, and writes the recovery copy only once', () => {
    const fresh = { now: 'f2', kept: 'f2', inRecovery: 'f2' };
    expect(kinds({ ...done(), storage: fresh })).toEqual([]);
    for (const storage of [
      { ...fresh, kept: null },
      { ...fresh, inRecovery: 'f1' },
    ]) {
      expect(kinds({ ...done(), storage })).toEqual(['storage-access']);
      expect(kinds({ ...done(), recoveryRecipient: null, storage })).toEqual([
        'storage-access',
      ]);
    }
  });

  it('leaves it out when Flui does not say what opens the storage', () => {
    const unknown = { now: null, kept: null, inRecovery: null };
    expect(kinds({ ...done(), storage: unknown })).toEqual([]);
    expect(
      kinds({
        ...done(),
        vaultRecipient: null,
        recoveryRecipient: null,
        policy: null,
        storage: unknown,
      }),
    ).toEqual(['init', 'create', 'run', 'storage-access']);
  });
});
