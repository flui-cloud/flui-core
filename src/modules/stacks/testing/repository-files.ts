/** A repository of GitHub with these files, whichever commit is asked. */
export function repositoryFiles(
  files: Record<string, string>,
  life: { silent: boolean },
) {
  const notFound = () => Object.assign(new Error('Not Found'), { status: 404 });
  return {
    repos: {
      getCommit: async ({ ref }: { ref: string }) => ({
        data: {
          sha: ref.padEnd(40, '0'),
          commit: { tree: { sha: 'tree' } },
        },
      }),
      getContent: async ({ path }: { path: string }) => {
        if (life.silent) throw new Error('connect ETIMEDOUT');
        if (!(path in files)) throw notFound();
        const content = Buffer.from(files[path]).toString('base64');
        return { data: { encoding: 'base64', content } };
      },
    },
    git: {
      getTree: async () => ({
        data: {
          tree: Object.keys(files).map((path) => ({ type: 'blob', path })),
        },
      }),
    },
  };
}
