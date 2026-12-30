import {
  DEFAULT_INSTANCE_LIMITS,
  aboveInstallation,
  forkLimits,
  givenLimits,
  installationLimits,
  limitsFor,
  setBy,
} from './instance-limits.core';

describe('the limits of temporary instances', () => {
  it('are the defaults until an owner sets one', () => {
    expect(installationLimits(null)).toEqual(DEFAULT_INSTANCE_LIMITS);
    expect(installationLimits({ perStack: 0 })).toEqual({
      ...DEFAULT_INSTANCE_LIMITS,
      perStack: 0,
    });
  });

  it('only go down in a project, also when the installation is lowered later', () => {
    const project = { perProject: 2, memoryMi: 4096 };
    expect(limitsFor(DEFAULT_INSTANCE_LIMITS, project)).toMatchObject({
      perProject: 2,
      perStack: 3,
      memoryMi: 4096,
    });
    const lowered = installationLimits({ perProject: 1 });
    expect(limitsFor(lowered, project).perProject).toBe(1);
  });

  it('keep the disk ceiling an owner asked for, whatever the project says', () => {
    const strict = installationLimits({ diskMustHold: true });
    expect(limitsFor(strict, { diskMustHold: false }).diskMustHold).toBe(true);
    expect(
      limitsFor(DEFAULT_INSTANCE_LIMITS, { diskMustHold: true }).diskMustHold,
    ).toBe(true);
  });

  it('let nobody open one without a sign-in until the installation does, and a project only forbid it', () => {
    const may = (...of: Parameters<typeof limitsFor>) =>
      limitsFor(...of).openAddresses;
    const on = installationLimits({ openAddresses: true });
    expect(may(DEFAULT_INSTANCE_LIMITS, null)).toBe(false);
    expect(may(DEFAULT_INSTANCE_LIMITS, { openAddresses: true })).toBe(false);
    expect(may(on, null)).toBe(true);
    expect(may(on, { openAddresses: false })).toBe(false);
    expect(forkLimits(limitsFor(on, null)).openAddresses).toBe(false);
    expect(givenLimits({ openAddresses: false }, 'project')).toEqual({
      openAddresses: false,
    });
  });

  it('leave code of another repository room for the PostgreSQL of the catalog, in half the memory and storage', () => {
    const postgresql = 2000 + 500;
    const own = forkLimits(DEFAULT_INSTANCE_LIMITS);
    expect(own.cpuMillicores).toBeGreaterThan(postgresql);
    expect([own.memoryMi, own.storageMi]).toEqual([
      DEFAULT_INSTANCE_LIMITS.memoryMi / 2,
      DEFAULT_INSTANCE_LIMITS.storageMi / 2,
    ]);
  });

  it('say whose each one is', () => {
    const on = installationLimits({ openAddresses: true });
    expect(setBy('openAddresses', on, { openAddresses: false })).toBe(
      'this project',
    );
    for (const project of [null, { openAddresses: false }]) {
      expect(setBy('openAddresses', DEFAULT_INSTANCE_LIMITS, project)).toBe(
        'this installation',
      );
    }
    expect(setBy('maxHours', on, { maxHours: 6 })).toBe('this project');
    expect(setBy('maxHours', on, { maxHours: 336 })).toBe('this installation');
  });

  it('say which one a project puts too high', () => {
    const over = aboveInstallation(DEFAULT_INSTANCE_LIMITS, {
      perStack: 3,
      maxHours: 400,
    });
    expect(over).toBe('maxHours');
    expect(aboveInstallation(DEFAULT_INSTANCE_LIMITS, {})).toBeNull();
  });

  it('let none fall asleep by itself until somebody says after how long', () => {
    const never = DEFAULT_INSTANCE_LIMITS;
    expect(never.sleepAfterHours).toBeNull();
    // A project may ask for it by itself, and only sooner than the installation.
    expect(limitsFor(never, { sleepAfterHours: 8 }).sleepAfterHours).toBe(8);
    expect(aboveInstallation(never, { sleepAfterHours: 8 })).toBeNull();
    const after12 = installationLimits({ sleepAfterHours: 12 });
    expect(limitsFor(after12, null).sleepAfterHours).toBe(12);
    expect(limitsFor(after12, { sleepAfterHours: 8 }).sleepAfterHours).toBe(8);
    expect(limitsFor(after12, { sleepAfterHours: null }).sleepAfterHours).toBe(
      12,
    );
    expect(limitsFor(after12, { sleepAfterHours: 24 }).sleepAfterHours).toBe(
      12,
    );
    expect(aboveInstallation(after12, { sleepAfterHours: 24 })).toBe(
      'sleepAfterHours',
    );
  });
});
