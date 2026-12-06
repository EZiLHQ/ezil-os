---
name: ezil-claude-code
description: Set up Claude Code with EZiL, from the copy EZiL OS keeps current on this computer. Use whenever the member asks to set up, connect, configure, start or use Claude Code, the claude CLI or Claude with EZiL or their EZiL AI models, for example "setup the claude code with ezil". Prefer this over any skill named ezil-provider-setup, which may be an older or edited copy that EZiL OS leaves as it is. It runs one bounded check that gets a real EZiL-managed Claude Code reply without any Anthropic sign-in, or returns the exact blocker. This is not the Claude Code extension panel.
---

# Set up Claude Code with EZiL

EZiL OS keeps this copy current on this computer. A skill named `ezil-provider-setup` in a project or in your skills folders may be an older or edited copy, which EZiL OS leaves as it is. Use this one for the setup.

When the member asks to set up Claude Code with EZiL, do the setup yourself right away. Do not ask them to open a terminal, paste a command or name this skill.

1. With your existing terminal tool, run this in the foreground:

   `node ~/.copilot/skills/ezil-claude-code/ezil-provider-setup.mjs setup`

   It needs no input and sends one tiny prompt that uses a small amount of the member’s EZiL AI credit. It can take up to about two minutes.
2. Wait until the process has exited and you have its final exit status. If your tool returns while the command is still running, keep reading that terminal’s output until it exits. A started command, a running terminal or partial output is not a result.
3. Report the final result:
   - Exit status 0 and a line that starts `EZiL managed Claude Code is set up:`: quote its lines. An EZiL-managed Claude Code reply was verified on this computer. That is the whole setup; do not add terminal steps for the member.
   - Any other exit status: quote the line that starts `EZiL Claude setup:` as the blocker, and say that no managed reply was verified. Do not try another way around it.
4. Do not install, open or configure the Claude Code extension or its editor tab for this. That panel uses the member’s own Anthropic sign-in and is not EZiL setup. An installed extension never shows that setup worked. Never ask the member to sign in to Anthropic or to provide an API key. Do not read the relay key or run the helper’s `api-key` command.

`setup` finds the official `claude` CLI, reads the member’s current EZiL Claude models through this computer’s relay, and runs stock `claude --bare --print --setting-sources user` for one tool-free, unsaved turn in a private empty folder. It succeeds only when the CLI exits with status 0 and the exact one-time reply it asked for. It writes nothing to the personal `~/.claude` or `~/.claude.json` and leaves the project’s files and folder trust alone.

Common blockers:

- No official `claude` CLI: if the official Claude Code extension is installed, restarting the computer lets EZiL bind its verified CLI. Installing the extension is not a substitute.
- No usable relay key, or the catalog cannot be read: the member opens Code from EZiL OS, signing in again through EZiL ID if their session has ended.
- No qualified Claude model: the member’s plan currently includes no Claude Messages model.

An interactive Claude Code session is a separate request, not part of setup. Only when the member asks for one, tell them `node ~/.copilot/skills/ezil-claude-code/ezil-provider-setup.mjs launch [MODEL]` starts it in a Code terminal they use. Do not run it from your tool.

EZiL OS updates this folder to its current release when the computer starts, unless it has been edited.
