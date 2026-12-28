import { passwordLoginSet, sshKeyAdded } from './ssh-access.outcome';

const node = (name: string, outcome: string, problem?: string) => ({
  name,
  outcome,
  problem,
});

describe('what the servers answered', () => {
  it('succeeds when each one took the change or already had it', () => {
    expect(
      sshKeyAdded({ nodes: [node('a', 'changed'), node('b', 'unchanged')] }),
    ).toEqual({ state: 'succeeded', says: 'The key can log in on 2 servers.' });
  });

  it('counts and names the ones that did not', () => {
    expect(
      sshKeyAdded({
        nodes: [node('a', 'changed'), node('b', 'failed', 'no answer')],
      }),
    ).toEqual({
      state: 'failed',
      reason: 'partly_done',
      says: 'It did not work on 1 of 2 servers. b: no answer.',
    });
  });

  it('says which way password login went', () => {
    const answer = { nodes: [node('a', 'changed')] };
    const says = (allowed: boolean) =>
      passwordLoginSet(answer, { params: {}, query: {}, body: { allowed } })
        .says;
    expect(says(false)).toBe('Password login is off on 1 server.');
    expect(says(true)).toContain('back to its own setting');
  });

  it('does not call an empty answer a success', () => {
    expect(sshKeyAdded({ nodes: [] }).state).toBe('uncertain');
    expect(sshKeyAdded(null).state).toBe('uncertain');
  });
});
