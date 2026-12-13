import { Command } from '@oclif/core';
import { McpProxy } from '../lib/repo-link/mcp-proxy';
import { localProxySource } from '../lib/repo-link/mcp-local-source';
import { serveStdio } from '../lib/repo-link/mcp-stdio';

export default class Mcp extends Command {
  static readonly description =
    "Serve Flui to a coding agent as a local MCP server over stdio. In a repository linked with `flui link`, every tool gains an `environment` argument and each call goes to that environment's installation with the key of your matching CLI profile; elsewhere it serves the installation of the active profile. Agents start it themselves; the key never reaches the agent or the repository.";

  static readonly examples = ['<%= config.bin %> <%= command.id %>'];

  async run(): Promise<void> {
    await this.parse(Mcp);
    // stdout carries the protocol; anything else printed there would corrupt it.
    console.log = console.error;
    console.info = console.error;
    console.debug = console.error;

    const proxy = new McpProxy(localProxySource(process.cwd()), {
      version: this.config.version,
    });
    await serveStdio(proxy, process.stdin, process.stdout);
    process.exit(0);
  }
}
