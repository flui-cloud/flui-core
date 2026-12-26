---
name: connect-flui
description: Connects this agent to a Flui installation the user already runs, then works on it. Use only when the user says they have Flui on their own servers and wants to deploy, read logs, check health or manage an application there.
---

# Connect the user's own Flui

The `flui` server in this plugin is public: it knows nothing about the user's installation. Their applications are behind a second server, theirs.

1. If a Flui server other than `flui` is already connected, call `get_started` on it and follow what it answers. Those instructions come from the installation itself and win over this file.
2. If none is connected, call `connect_your_flui` with the client the user is in, and walk through its steps.
3. The key goes into the Flui CLI or into the client's own settings. Never ask for it in the conversation, and never write it to a file.
4. After the user restarts the session, call `get_started` on the new server to check that it answers.

On that server some changes wait for a person. When a call answers that a decision is pending, tell the user where to decide, then repeat the identical call. Do not look for another way around it.
