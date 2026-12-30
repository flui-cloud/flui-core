jest.mock('@kubernetes/client-node', () => ({}));

import { RunVolumeCopyProcessor } from './run-volume-copy.processor';
import { Logger } from '@nestjs/common';
import { NOT_FINISHED } from '../services/backup-failure.util';
import { originalStopped } from '../../stacks/stack-errors';
import { BackupJobStatus } from '../enums/backup-job.enum';

/**
 * A run that stops before it reaches a verdict must still leave one: a job left
 * pending or running is never alerted on and reads as in progress for ever.
 */
describe('RunVolumeCopyProcessor — a run that cannot finish', () => {
  function build(over: { policy?: unknown; cluster?: unknown } = {}) {
    const jobsService = {
      findById: jest.fn(async (id: string) => ({ id, policyId: 'p1' })),
      update: jest.fn(),
    };
    const policy =
      'policy' in over
        ? over.policy
        : {
            id: 'p1',
            userId: 'u1',
            scopeSelector: { applicationIds: ['a1'] },
            destinations: [{ destinationId: 'd1', role: 'primary' }],
          };
    const processor = new RunVolumeCopyProcessor(
      jobsService as never,
      { findById: async () => policy } as never,
      { findById: async (id: string) => ({ id }) } as never,
      {
        findById: async (id: string) => ({
          id,
          slug: 'shop',
          clusterId: 'c1',
          k8sNamespace: 'shop',
        }),
      } as never,
      {} as never,
      {} as never,
      { findOne: async () => over.cluster ?? null } as never,
      {} as never,
    );
    return { processor, jobsService };
  }

  const job = { data: { backupJobId: 'job-1' } } as never;

  it('fails the job when its policy is gone', async () => {
    const { processor, jobsService } = build({ policy: null });
    await expect(processor.handle(job)).rejects.toThrow('not found');
    expect(jobsService.update).toHaveBeenCalledWith(
      'job-1',
      expect.objectContaining({
        status: BackupJobStatus.FAILED,
        errorMessage: NOT_FINISHED,
      }),
    );
  });

  it('fails the job when the volumes cannot be listed after it started', async () => {
    const { processor, jobsService } = build();
    await expect(processor.handle(job)).rejects.toThrow('no kubeconfig');
    expect(jobsService.update.mock.calls.map((c) => c[1].status)).toEqual([
      BackupJobStatus.RUNNING,
      BackupJobStatus.FAILED,
    ]);
    expect(jobsService.update.mock.calls[1][1].errorMessage).toBe(NOT_FINISHED);
  });

  describe('when the application is stopped for another copy', () => {
    const until = new Date(Date.now() + 10 * 60_000).toISOString();

    function held({
      from = 'data',
      queueFails = false,
      broken = new Error('kopia Job shop/kopia-snap-1 failed: rows'),
    } = {}) {
      const waiting: Array<{ name: string; data: never; delay: number }> = [];
      const states: Array<Record<string, any>> = [];
      const taken: string[] = [];
      const state = { isStopped: true };
      const processor = new RunVolumeCopyProcessor(
        {
          findById: async (id: string) => ({ id, policyId: 'p1' }),
          update: async (_id: string, change: never) =>
            void states.push(change),
        } as never,
        {
          findById: async () => ({
            id: 'p1',
            userId: 'u1',
            scopeSelector: { applicationIds: ['a1'] },
            destinations: [{ destinationId: 'd1', role: 'primary' }],
          }),
        } as never,
        { findById: async (id: string) => ({ id }) } as never,
        { findById: async (id: string) => ({ id, slug: 'shop' }) } as never,
        {
          createForApp: async ({ volumeName }: { volumeName: string }) => {
            if (state.isStopped && volumeName === from) {
              throw originalStopped(until);
            }
            if (volumeName === 'broken') throw broken;
            taken.push(volumeName);
            return { interruptionSeconds: 7 };
          },
        } as never,
        {
          resolveForApplication: async () =>
            ['data', 'broken', 'more'].map((name) => ({ name })),
        } as never,
        { findOne: async () => ({ kubeconfigEncrypted: 'kc' }) } as never,
        { decrypt: () => 'kubeconfig' } as never,
        undefined,
        {
          add: async (
            name: string,
            data: never,
            { delay }: { delay: number },
          ) => {
            if (queueFails) throw new Error('redis is gone');
            waiting.push({ name, data: structuredClone(data), delay });
          },
        } as never,
      );
      return { processor, waiting, states, taken, state };
    }

    it('waits for it, and is taken then', async () => {
      const { processor, waiting, states, taken, state } = held();
      await processor.handle(job);
      expect(waiting).toHaveLength(1);
      expect(waiting[0].name).toBe('run-volume-copy');
      expect(waiting[0].delay).toBeGreaterThan(9 * 60_000);
      expect(states.at(-1)).toMatchObject({
        status: BackupJobStatus.PENDING,
        errorMessage: expect.stringContaining('once it runs again'),
      });
      state.isStopped = false;
      await processor.handle({ data: waiting[0].data } as never);
      expect(taken).toEqual(['data', 'more']);
      expect(states.map((s) => s.status)).toEqual([
        BackupJobStatus.RUNNING,
        BackupJobStatus.PENDING,
        BackupJobStatus.RUNNING,
        BackupJobStatus.PARTIALLY_COMPLETED,
      ]);
      // Nothing of the wait is said of one that was taken.
      expect(states[2].errorMessage).toBeNull();
    });

    it('goes on with the volumes that are left, and tells of all of them', async () => {
      const { processor, waiting, states, taken, state } = held({
        from: 'more',
      });
      await processor.handle(job);
      expect(taken).toEqual(['data']);
      state.isStopped = false;
      await processor.handle({ data: waiting[0].data } as never);
      expect(taken).toEqual(['data', 'more']);
      expect(states.at(-1)).toMatchObject({
        status: BackupJobStatus.PARTIALLY_COMPLETED,
        errorMessage: `broken: ${NOT_FINISHED}`,
        metadata: {
          volumesCopied: ['data', 'more'],
          stoppedSeconds: { data: 7, more: 7 },
        },
      });
    });

    it('tells of each volume apart, and keeps what was printed for the log', async () => {
      const log = jest.spyOn(Logger.prototype, 'error').mockReturnValue();
      const refusal = Object.assign(new Error('refused'), {
        response: {
          code: 'VOLUME_COPY_REFUSED',
          dataDirectoryDetected: 'postgres',
        },
      });
      const { processor, states } = held({ broken: refusal, from: 'none' });
      const { volumeBackups } = processor as never as {
        volumeBackups: { createForApp: (r: never) => Promise<unknown> };
      };
      const copy = volumeBackups.createForApp;
      const printed =
        'kopia Job shop/kopia-snap-1 failed: /flui/volumes/data/ada.txt';
      volumeBackups.createForApp = async (request: never) => {
        const { volumeName } = request as { volumeName: string };
        if (volumeName === 'data') throw new Error(printed);
        return copy(request);
      };
      await processor.handle(job);
      const waits = 'holds a postgres data directory and is being written to';
      expect(states.at(-1)).toMatchObject({
        status: BackupJobStatus.PARTIALLY_COMPLETED,
        errorMessage: `data: ${NOT_FINISHED} broken: ${waits}.`,
        metadata: {
          volumesCopied: ['more'],
          volumesFailed: [{ volume: 'data', reason: NOT_FINISHED }],
          volumesNeedingDecision: [{ volume: 'broken', reason: waits }],
        },
      });
      expect(log).toHaveBeenCalledWith(expect.stringContaining(printed));
      log.mockRestore();
    });

    it('fails when it cannot be put off, and does not wait for ever', async () => {
      const { processor, states } = held({ queueFails: true });
      await expect(processor.handle(job)).rejects.toThrow(/stopped/);
      expect(states.map((s) => s.status)).toEqual([
        BackupJobStatus.RUNNING,
        BackupJobStatus.FAILED,
      ]);
    });
  });
});
