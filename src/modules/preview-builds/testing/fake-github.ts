import { createHash } from 'node:crypto';

/** GitHub gives no milliseconds. */
const nowInSeconds = () => new Date().toISOString().replace(/\.\d+Z$/, 'Z');

interface Pull {
  number: number;
  state: 'open' | 'closed';
  sha: string;
  branch: string;
  fork: boolean;
  createdAt: string;
  closedAt?: string | null;
  files: string[];
}

interface Run {
  id: number;
  path: string;
  request: string;
  commit: string;
  status: 'queued' | 'completed';
  conclusion: string | null;
  startedAt?: string;
  /** Set when a pull request started it, and not Flui. */
  of?: { headSha: string; repositoryId: number };
}

interface Artifact {
  id: number;
  run: number;
  name: string;
  size_in_bytes: number;
  expired: boolean;
  created_at: string;
}

export const shaOf = (word: string): string =>
  // eslint-disable-next-line sonarjs/hashing -- git names a commit with it
  createHash('sha1').update(word).digest('hex');

const refusal = (status: number, message: string) =>
  Object.assign(new Error(message), { name: 'HttpError', status });

/**
 * One repository on GitHub, answering what Octokit is asked in the shape GitHub
 * answers it. `down` is GitHub not answering at all.
 */
export class FakeGithub {
  down = false;
  /** What it refuses or fails at, by the name `asked` gives it, with the status. */
  readonly fails = new Map<string, number>();
  /** The files of every commit, and of those that have their own. */
  readonly files: Record<string, string> = {};
  readonly filesAt = new Map<string, Record<string, string>>();
  /** Of Flui, unless `by` says which person wrote it. */
  readonly comments: Array<{
    id: number;
    number: number;
    body: string;
    by?: string;
  }> = [];
  readonly statuses: Array<{
    sha: string;
    state: string;
    context: string;
    description: string;
  }> = [];
  readonly asked: string[] = [];
  readonly pulls = new Map<number, Pull>();
  readonly runs: Run[] = [];
  readonly artifacts: Artifact[] = [];
  /** What it was asked to start, and with what. */
  readonly started: Array<{ file: string; inputs: Record<string, string> }> =
    [];

  constructor(
    readonly id: number,
    readonly fullName: string,
  ) {}

  open(number: number, files: string[], over: Partial<Pull> = {}): FakeGithub {
    this.pulls.set(number, {
      number,
      state: 'open',
      sha: shaOf(`${number}-1`),
      branch: `feature/${number}`,
      fork: false,
      createdAt: new Date().toISOString(),
      files,
      ...over,
    });
    return this;
  }

  /** The commit each one was pushed on. */
  readonly parents = new Map<string, string>();

  push(number: number, word: string): string {
    const pull = this.pulls.get(number);
    this.parents.set(shaOf(word), pull.sha);
    pull.sha = shaOf(word);
    return pull.sha;
  }

  /** What it says of any two commits, in place of what is so. */
  compared: { status?: string } | null = null;

  /** The history before it is gone: GitHub shows the same of the pull request. */
  forcePush(number: number, word: string): string {
    const pull = this.pulls.get(number);
    pull.sha = shaOf(word);
    return pull.sha;
  }

  private comesAfter(commit: string, earlier: string): boolean {
    for (let at = commit; at; at = this.parents.get(at)) {
      if (at === earlier) return true;
    }
    return false;
  }

  close = (number: number, closedAt: string | null = nowInSeconds()) =>
    Object.assign(this.pulls.get(number), { state: 'closed', closedAt });
  reopen = (number: number) =>
    Object.assign(this.pulls.get(number), { state: 'open', closedAt: null });

  /** GitHub runs the file for forks on the last commit of one, which leaves its image. */
  builtByFork(
    number: number,
    slug: string,
    conclusion: string | null = 'success',
  ): Run {
    const { sha } = this.pulls.get(number);
    const id = 1000 + this.runs.length;
    const run: Run = {
      id,
      path: `.github/workflows/preview-flui-${slug}.forks.yml`,
      request: 'whatever they like',
      commit: sha,
      status: conclusion ? 'completed' : 'queued',
      conclusion,
      of: { headSha: sha, repositoryId: this.id + 1 },
    };
    this.runs.unshift(run);
    this.artifacts.push({
      id: 70_000 + id,
      run: id,
      name: 'flui-image',
      size_in_bytes: 1000,
      expired: false,
      created_at: new Date().toISOString(),
    });
    return run;
  }

  /** Ends the builds of a commit, or all those going on. */
  finish(conclusion = 'success', commit?: string): void {
    for (const run of this.runs) {
      if (run.status === 'completed' || (commit && run.commit !== commit))
        continue;
      Object.assign(run, { status: 'completed', conclusion });
    }
  }

  octokit() {
    const answer =
      <T>(name: string, of: (asked: any) => T) =>
      async (asked: any) => {
        this.asked.push(name);
        if (this.down) throw refusal(503, 'Service Unavailable');
        if (this.fails.has(name)) {
          throw refusal(this.fails.get(name), `No to ${name}`);
        }
        return { status: 200, data: of(asked) };
      };
    const pullOf = ({ pull_number }: { pull_number: number }) => {
      const pull = this.pulls.get(pull_number);
      if (!pull) throw refusal(404, 'Not Found');
      return pull;
    };
    const page = <T>(all: T[], { page = 1, per_page = 30 }: any): T[] =>
      all.slice((page - 1) * per_page, page * per_page);
    return {
      repos: {
        get: answer('repos.get', () => this.repository()),
        getCommit: answer('repos.getCommit', ({ ref }) => ({
          sha: ref,
          commit: { tree: { sha: ref } },
        })),
        getContent: answer('repos.getContent', ({ path, ref }) => {
          const content = this.filesOf(ref)[path];
          if (content === undefined) throw refusal(404, 'Not Found');
          return {
            encoding: 'base64',
            content: Buffer.from(content).toString('base64'),
          };
        }),
        createCommitStatus: answer(
          'repos.status',
          ({ sha, state, context, description }) => {
            this.statuses.push({ sha, state, context, description });
          },
        ),
        listBranchesForHeadCommit: answer('repos.branches', () => []),
        compareCommitsWithBasehead: answer('repos.compare', ({ basehead }) => {
          const [base, head] = basehead.split('...');
          if (base === head) return { status: 'identical' };
          if (this.compared) return this.compared;
          return {
            status: this.comesAfter(head, base) ? 'ahead' : 'diverged',
          };
        }),
      },
      pulls: {
        get: answer('pulls.get', (asked) => this.pullShown(pullOf(asked))),
        list: answer('pulls.list', (asked) =>
          page(
            [...this.pulls.values()]
              .filter((p) => p.state === asked.state)
              .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
            asked,
          ).map((p) => this.pullShown(p)),
        ),
        listFiles: answer('pulls.listFiles', (asked) =>
          page(pullOf(asked).files, asked).map((filename) => ({
            sha: shaOf(filename),
            filename,
            status: 'modified',
            additions: 1,
            deletions: 0,
            changes: 1,
          })),
        ),
      },
      issues: {
        listComments: answer('issues.list', (asked) =>
          page(
            this.comments.filter((c) => c.number === asked.issue_number),
            asked,
          ).map(({ by, ...c }) => ({
            ...c,
            user: by
              ? { login: by, type: 'User' }
              : { login: 'flui[bot]', type: 'Bot' },
            author_association: 'NONE',
          })),
        ),
        createComment: answer('issues.create', ({ issue_number, body }) => {
          const comment = {
            id: 5000 + this.comments.length,
            number: issue_number,
            body,
          };
          this.comments.push(comment);
          return { id: comment.id };
        }),
        updateComment: answer('issues.update', ({ comment_id, body }) => {
          const comment = this.comments.find((c) => c.id === comment_id);
          if (!comment) throw refusal(404, 'Not Found');
          comment.body = body;
          return { id: comment.id };
        }),
      },
      git: {
        getTree: answer('git.getTree', ({ tree_sha }) => ({
          truncated: false,
          tree: Object.keys(this.filesOf(tree_sha)).map((path) => ({
            path,
            type: 'blob',
          })),
        })),
        getRef: answer('git.getRef', ({ ref }) => {
          const branch = ref.replace(/^heads\//, '');
          const pull = [...this.pulls.values()].find(
            (p) => p.branch === branch,
          );
          if (branch !== 'main' && !pull) throw refusal(404, 'Not Found');
          return {
            ref: `refs/heads/${branch}`,
            object: { type: 'commit', sha: pull?.sha ?? shaOf('main') },
          };
        }),
      },
      actions: {
        createWorkflowDispatch: answer(
          'actions.dispatch',
          ({ workflow_id, inputs }) => {
            this.started.push({ file: workflow_id, inputs });
            this.runs.unshift({
              id: 1000 + this.runs.length,
              path: `.github/workflows/${workflow_id}`,
              request: inputs.request,
              commit: inputs.commit,
              status: 'queued',
              conclusion: null,
            });
          },
        ),
        getWorkflowRun: answer('actions.run', ({ run_id }) => {
          const run = this.runs.find((r) => r.id === run_id);
          if (!run) throw refusal(404, 'Not Found');
          return this.runShown(run);
        }),
        listWorkflowRunArtifacts: answer(
          'actions.artifacts',
          ({ run_id, name }) => {
            const artifacts = this.artifacts.filter(
              (a) => a.run === run_id && a.name === name,
            );
            return { total_count: artifacts.length, artifacts };
          },
        ),
        listWorkflowRuns: answer('actions.runs', (asked) => {
          const runs = this.runs.filter(
            (r) =>
              r.path.endsWith(`/${asked.workflow_id}`) &&
              (asked.event === 'pull_request') === !!r.of &&
              (!asked.head_sha || r.of?.headSha === asked.head_sha),
          );
          return {
            total_count: runs.length,
            workflow_runs: runs.map((r) => this.runShown(r)),
          };
        }),
      },
    };
  }

  private filesOf(commit: string): Record<string, string> {
    return this.filesAt.get(commit) ?? this.files;
  }

  private repository() {
    const [login, name] = this.fullName.split('/');
    return {
      id: this.id,
      name,
      full_name: this.fullName,
      owner: { login, id: 7, type: 'Organization' },
      default_branch: 'main',
    };
  }

  private pullShown(pull: Pull) {
    const own = this.repository();
    return {
      id: 900_000 + pull.number,
      number: pull.number,
      state: pull.state,
      title: 'What anybody may write',
      created_at: pull.createdAt,
      closed_at: pull.closedAt ?? null,
      merged_at: null as string | null,
      head: {
        ref: pull.branch,
        sha: pull.sha,
        repo: pull.fork ? { ...own, id: this.id + 1 } : own,
      },
      base: { ref: 'main', sha: shaOf('main'), repo: own },
    };
  }

  private runShown(run: Run) {
    return {
      id: run.id,
      html_url: `https://github.test/${this.fullName}/actions/runs/${run.id}`,
      path: run.path,
      event: run.of ? 'pull_request' : 'workflow_dispatch',
      display_title: `Flui preview ${run.request}`,
      head_branch: 'main',
      head_sha: run.of?.headSha ?? shaOf('main'),
      created_at: '2026-01-01T00:00:00Z',
      run_started_at: run.startedAt ?? '2026-01-01T00:00:00Z',
      status: run.status,
      conclusion: run.conclusion,
      pull_requests: [] as Array<{ number: number }>,
      repository: { id: this.id },
      head_repository: { id: run.of?.repositoryId ?? this.id },
    };
  }
}
