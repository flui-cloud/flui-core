import { Args, Command, Flags } from '@oclif/core';
import {
  AGENT_REQUESTS,
  AgentRequestView,
  agentRequestsApi,
  followRequest,
  isOver,
  paintStage,
  requestLines,
  stageOf,
} from '../../lib/agent-requests';

const WENT_WRONG = new Set(['failed', 'not started', 'needs a check']);

export default class AgentRequest extends Command {
  static readonly description =
    'One request of an agent: what it covers, the answer, and the checked outcome';

  static readonly examples = [
    '<%= config.bin %> <%= command.id %> 3f2b8c1e-...',
    '<%= config.bin %> <%= command.id %> 3f2b8c1e-... --wait',
    '<%= config.bin %> <%= command.id %> 3f2b8c1e-... --check',
  ];

  static readonly args = {
    id: Args.string({ description: 'The request', required: true }),
  };

  static readonly flags = {
    wait: Flags.boolean({
      description: 'Follow it until it is over',
      exclusive: ['check'],
    }),
    timeout: Flags.integer({
      description: 'Minutes to follow it for',
      default: 30,
      min: 1,
      max: 24 * 60,
      dependsOn: ['wait'],
    }),
    check: Flags.boolean({
      description:
        'Look again at the real state of a request whose outcome could not be told. Nothing is sent again.',
    }),
    json: Flags.boolean({ description: 'Print the request as JSON' }),
  };

  async run(): Promise<void> {
    const { args, flags } = await this.parse(AgentRequest);
    const api = agentRequestsApi();
    const path = `${AGENT_REQUESTS}/${encodeURIComponent(args.id)}`;
    let request: AgentRequestView;
    if (flags.wait) {
      request = await followRequest(api, encodeURIComponent(args.id), {
        timeoutMs: flags.timeout * 60_000,
        onChange: (r) => {
          if (!flags.json) this.logToStderr(paintStage(stageOf(r)));
        },
      });
    } else if (flags.check) {
      request = await api.post<AgentRequestView>(`${path}/check`);
    } else {
      request = await api.get<AgentRequestView>(path);
    }

    this.log(
      flags.json
        ? JSON.stringify(request, null, 2)
        : requestLines(request).join('\n'),
    );
    if (flags.wait && !isOver(request)) {
      this.error('It is not over yet. Flui goes on without this command.', {
        exit: 2,
      });
    }
    if (flags.wait && WENT_WRONG.has(stageOf(request))) this.exit(1);
  }
}
