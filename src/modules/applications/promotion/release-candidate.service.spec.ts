import { StackInstanceState } from '../../stacks/core/stack-instance-state.core';
import {
  ReleaseCandidate,
  candidateRefusals,
  othersToRelease,
} from './release-candidate.core';
import { ReleaseCandidateService } from './release-candidate.service';

const about = (over: Partial<ReleaseCandidate> = {}): ReleaseCandidate => ({
  code: 'k3x9q2',
  title: 'Shop (k3x9q2)',
  state: StackInstanceState.READY,
  sameStack: true,
  inUse: true,
  fromPullRequest: false,
  ownBuild: true,
  others: [],
  ...over,
});

describe('a version tried in a temporary instance', () => {
  it('is only asked about when the source is in one', async () => {
    const findOne = jest.fn();
    const service = new ReleaseCandidateService({
      manager: { findOne },
    } as never);
    const app = { id: 'a', stackInstanceId: null } as never;
    expect(await service.about(app, app, 'r', 'sha256:1')).toBeNull();
    expect(findOne).not.toHaveBeenCalled();
  });

  it('says every reason at once, and none when there is none', () => {
    expect(candidateRefusals(about(), 'web', 'Web')).toEqual([]);
    const all = candidateRefusals(
      about({
        sameStack: false,
        fromPullRequest: true,
        state: StackInstanceState.FAILED,
        inUse: false,
      }),
      'web',
      'Web',
    );
    expect(all.map((r) => r.code)).toEqual([
      'ANOTHER_STACK',
      'FROM_PULL_REQUEST',
      'INSTANCE_NOT_READY',
      'NOT_THE_TRIED_VERSION',
    ]);
    expect(all[1].message).toMatch(
      /after the merge the code may differ: build and try the branch/,
    );
  });

  it('names the components left behind', () => {
    expect(othersToRelease(about(), 'Web')).toBeNull();
    const others = [{ from: {}, to: { name: 'Api' } }] as never;
    expect(othersToRelease(about({ others }), 'Web')).toMatch(
      /other versions of Api .* releases Web only/,
    );
  });
});
