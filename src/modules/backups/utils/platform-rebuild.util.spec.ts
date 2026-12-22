import { OperationStep } from '../../infrastructure/servers/entities/infrastructure-operations.entity';
import {
  RECORDED_STEPS,
  RebuildOperationState,
  rebuildOperationSteps,
  rebuildView,
  reportStep,
} from './platform-rebuild.util';

const LOST = '0b6f1f9e-2f7a-4c53-9a43-8f1d2a0c5e11';
const at = new Date('2026-12-21T10:00:00Z');

const state = (
  extra: Partial<RebuildOperationState> = {},
): RebuildOperationState => ({
  id: 'rb-1',
  lostClusterId: LOST,
  takenAt: '2026-12-21T08:00:00.000Z',
  done: { apply: '2026-12-21T09:00:00.000Z' },
  ...extra,
});

describe('platform rebuild operation', () => {
  it('records the steps from apply to close', () => {
    expect(RECORDED_STEPS).toEqual([
      'apply',
      'login',
      'ssh-ca',
      'zones',
      'plan',
      'rebuild',
      'verify',
      'close',
    ]);
    expect(rebuildOperationSteps().reduce((sum, s) => sum + s.weight, 0)).toBe(
      100,
    );
  });

  it('moves to the next step when one is done', () => {
    const next = reportStep(state(), 'login', { at });
    expect(next.state.done.login).toBe(at.toISOString());
    expect(next.currentStep).toBe(OperationStep.REBUILD_SSH_CA);
    expect(next.currentStepIndex).toBe(2);
    expect(next.completed).toBe(false);
  });

  it('keeps a failure beside the step and moves nothing forward', () => {
    const failed = reportStep(state(), 'login', {
      error: 'browser closed',
      at,
    });
    expect(failed.state.done.login).toBeUndefined();
    expect(failed.state.error).toEqual({
      step: 'login',
      message: 'browser closed',
      at: at.toISOString(),
    });
    expect(failed.currentStep).toBe(OperationStep.REBUILD_LOGIN);
    const retried = reportStep(failed.state, 'login', { at });
    expect(retried.state.error).toBeNull();
  });

  it('completes once close is done', () => {
    const done = Object.fromEntries(
      RECORDED_STEPS.map((s) => [s, at.toISOString()]),
    );
    const last = reportStep(state({ done }), 'close', { at });
    expect(last.completed).toBe(true);
    expect(last.progress).toBe(100);
    expect(last.currentStep).toBeNull();
  });

  it('shows the steps before apply as done, numbered out of ten, with the next one', () => {
    const view = rebuildView({
      id: 'op-1',
      status: 'IN_PROGRESS',
      startedAt: '2026-12-21T09:00:00Z',
      resourceId: 'new',
      metadata: { rebuild: state() },
    });
    expect(view.steps).toHaveLength(11);
    expect(view.steps.slice(0, 4).every((s) => s.done)).toBe(true);
    expect(view.next).toMatchObject({ id: 'login', number: 5, who: 'you' });
    expect(view.completed).toBe(false);
    expect(view.newClusterId).toBe('new');
  });
});
