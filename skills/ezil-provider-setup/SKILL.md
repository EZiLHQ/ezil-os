---
name: ezil-provider-setup
description: Set up Claude Code with EZiL. Use whenever the member asks to set up, connect, configure, start or use Claude Code, the claude CLI or Claude with EZiL or their EZiL AI models, for example "setup the claude code with ezil". It runs one bounded check that gets a real EZiL-managed Claude Code reply without any Anthropic sign-in, or returns the exact blocker. Also answers stock Codex status. This is not the Claude Code extension panel.
---

# Set up Claude Code with EZiL

When the member asks to set up Claude Code with EZiL, do the setup yourself right away. Do not ask them to open a terminal, paste a command or name this skill.

1. With your existing terminal tool, run the helper that sits next to this file with `setup`, in the foreground. For the workspace copy this is:

   `node .github/skills/ezil-provider-setup/ezil-provider-setup.mjs setup`

   For a copy in the user skills folder use `node ~/.copilot/skills/ezil-provider-setup/ezil-provider-setup.mjs setup`. It needs no input and sends one tiny prompt that uses a small amount of the member’s EZiL AI credit. It can take up to about two minutes.
2. Wait until the process has exited and you have its final exit status. If your tool returns while the command is still running, keep reading that terminal’s output until it exits. A started command, a running terminal or partial output is not a result.
3. Report the final result:
   - Exit status 0 and a line that starts `EZiL managed Claude Code is set up:`: quote its lines. An EZiL-managed Claude Code reply was verified on this computer. That is the whole setup; do not add terminal steps for the member.
   - Any other exit status: quote the line that starts `EZiL Claude setup:` as the blocker, and say that no managed reply was verified. Do not try another way around it.
4. Do not install, open or configure the Claude Code extension or its editor tab for this. That panel uses the member’s own Anthropic sign-in and is not EZiL setup. An installed extension never shows that setup worked. Never ask the member to sign in to Anthropic or to provide an API key. Do not read the relay key or run the helper’s `api-key` command.

What `setup` does:

- Finds the official `claude` CLI on the terminal PATH or at EZiL’s verified host path, `/usr/local/lib/ezil/claude-code/<version>/claude`.
- Reads the member’s current EZiL Claude models through this signed-in computer’s relay. It uses the Gateway default when that is a Claude model, otherwise the first included Claude model; `setup MODEL` picks one listed by `list`.
- Prepares the retained managed profile, then runs stock `claude --bare --print --setting-sources user` for one turn with no tools, no saved session and no permission prompts. It runs in a private empty folder with an empty throwaway config folder, so no project, parent-folder or saved settings can change its provider or key. A per-run credential helper supplies the key, and setup succeeds only when the CLI exits with status 0 and the exact one-time reply it asked for.

It writes nothing to the personal `~/.claude` or `~/.claude.json`, starts nothing at boot and leaves the project’s files and folder trust alone.

Common blockers:

- No official `claude` CLI: if the official Claude Code extension is installed, restarting the computer lets EZiL bind its verified CLI. Otherwise the member can install Anthropic’s stable CLI after verifying its signed manifest and checksum, on the home or workspace filesystem; the retained profiles mount is `noexec`. Installing the extension is not a substitute. [Claude Code installation and verification](https://code.claude.com/docs/en/setup)
- No usable relay key, or the catalog cannot be read: the member opens Code from EZiL OS, signing in again through EZiL ID if their session has ended.
- No qualified Claude model: the member’s plan currently includes no Claude Messages model.

## Interactive sessions

An interactive Claude Code session is a separate request, not part of setup. Only when the member asks to work with Claude Code interactively, tell them `node <skill folder>/ezil-provider-setup.mjs launch [MODEL]` starts it in a Code terminal they use, and `resume SESSION_ID [MODEL]` continues a managed conversation. Do not run these from your tool; they refuse to start without an interactive terminal. The first interactive launch asks for a text style and whether to trust the folder. Those are local questions for the member.

Managed conversations and settings use `/var/lib/ezil-profiles/cli/claude` on the retained AWS profiles mount, or `~/.ezil-managed-claude` without that mount. The helper keeps HOME and the normal shell environment, and removes conflicting vendor credentials and provider overrides from the managed child only. The personal `claude` command, its history and OpenCode are unchanged.

## Where the skill lives

Keep `SKILL.md` and `ezil-provider-setup.mjs` together in `.github/skills/ezil-provider-setup/` of a trusted workspace opened in EZiL Code. If that folder is ignored by the project’s `.gitignore` and the assistant does not offer the skill, place the same folder in the user skills folder `~/.copilot/skills/` instead of changing the project’s `.gitignore`. From the separate EZiL Chat web app, open the member’s computer through the existing Open EZiL Code handoff first. [VS Code Agent Skills](https://code.visualstudio.com/docs/agents/reference/agent-skills-reference)

## Stock Codex

For a personal profile, install the exact official stable package or verified Linux release, follow OpenAI’s sign-in instructions and run `codex` normally. Managed Codex on EZiL is not available. The staging Gateway’s Responses endpoint refuses stock Codex’s `include` field and its encrypted reasoning replay, so this skill leaves the managed provider unconfigured. [Codex CLI installation](https://github.com/openai/codex#quickstart)
