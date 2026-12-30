import { holderOfClone, holderOfInstance, jobsOf } from './data-holder';

const HELD = { id: 'copy', token: 't', attempt: 1 };
const holder = (applicationIds: string[]) =>
  holderOfClone(
    {} as never,
    HELD as never,
    {
      cloning: { applicationIds } as never,
    } as never,
  );

describe('whose data it is', () => {
  it('is of a permanent copy only what the copy made, whatever joined its stack since', () => {
    const { owns } = holder(['a1']);
    const app = (id: string, stackId: string) => ({ id, stackId }) as never;
    expect(owns(app('a1', 'copy'))).toBe(true);
    expect(owns(app('joined', 'copy'))).toBe(false);
    expect(owns(app('a1', 'elsewhere'))).toBe(false);
  });

  it('is told from what others run in the same space', () => {
    expect(jobsOf(holder([]))).toBe('flui.cloud/clone-data=copy');
    const instance = holderOfInstance(
      {} as never,
      { ...HELD, generation: 1 } as never,
      (sealed) => sealed,
    );
    expect(jobsOf(instance)).toBe('flui.cloud/instance-data');
    expect(instance.owns({ stackInstanceId: 'copy' } as never)).toBe(true);
    expect(instance.owns({ stackId: 'copy' } as never)).toBe(false);
  });
});
