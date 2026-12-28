jest.mock('@octokit/rest', () => ({ Octokit: class {} }));
jest.mock('@octokit/auth-app', () => ({ createAppAuth: jest.fn() }));

import { GitHubWorkflowService } from './github-workflow.service';

function setup(error?: { status: number }) {
  const cancelWorkflowRun = jest.fn(async () => {
    if (error) throw error;
  });
  const service = new GitHubWorkflowService(
    {} as never,
    { getOctokit: async () => ({ actions: { cancelWorkflowRun } }) } as never,
  );
  return {
    cancelWorkflowRun,
    cancel: () => service.cancelWorkflowRun('u1', 'acme', 'shop', '200'),
  };
}

describe('stopping a run', () => {
  it('asks GitHub for that run', async () => {
    const { cancel, cancelWorkflowRun } = setup();
    await cancel();
    expect(cancelWorkflowRun).toHaveBeenCalledWith({
      owner: 'acme',
      repo: 'shop',
      run_id: 200,
    });
  });

  it.each([409, 404])(
    'is done when it is over already (%s)',
    async (status) => {
      await expect(setup({ status }).cancel()).resolves.toBeUndefined();
    },
  );

  it('is not done when GitHub refuses', async () => {
    await expect(setup({ status: 403 }).cancel()).rejects.toEqual({
      status: 403,
    });
  });
});
