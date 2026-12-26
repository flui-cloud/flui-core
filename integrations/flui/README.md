# Flui for agents

[Flui](https://flui.cloud) is an open-source platform to run applications on your own servers and cloud accounts. This plugin adds a public MCP server and two skills to Claude Code, Codex and ChatGPT.

## What you can ask

- "I want to try Flui"
- "Show me the network and the firewall of an example Flui cluster"
- "What changes when I add a server?"
- "Connect this agent to my own Flui"

## What it does

| Tool                   | Answer                                                                     |
| ---------------------- | -------------------------------------------------------------------------- |
| `try_flui`             | The ways to try Flui that are open now, each with a link or a command      |
| `show_example_cluster` | Servers, network, firewall, applications and scaling of an example cluster |
| `preview_server_added` | What changes in the example cluster when a server is added                 |
| `connect_your_flui`    | The steps to connect an agent to the Flui you run                          |

The server needs no account. It reaches no installation, creates nothing, and labels example data as such. It takes no free text and no address, key or email, and it keeps only how often each tool was used.

## Install

Claude Code:

```bash
claude plugin marketplace add flui-cloud/flui-core
claude plugin install flui@flui-cloud
```

Codex:

```bash
codex plugin marketplace add flui-cloud/flui-core
codex plugin add flui@flui-cloud
```

Any other client: add `https://mcp.flui.cloud/mcp` as a Streamable HTTP server, without authentication.

## Help and privacy

[Documentation](https://docs.flui.cloud) · [Issues](https://github.com/flui-cloud/flui-core/issues) · [Privacy](https://flui.cloud/privacy) · Security reports: security@flui.cloud
