---
name: ezil-provider-setup
description: Set up Claude Code with EZiL. Use whenever the member asks to set up, connect, configure, start or use Claude Code, the claude CLI or Claude with EZiL or their EZiL AI models, for example "setup the claude code with ezil". It runs the EZiL CLI already on this EZiL OS computer to get one real EZiL-managed Claude Code reply without any Anthropic sign-in, or the exact blocker. Also answers stock Codex status. This is not the Claude Code extension panel.
---

# Set up Claude Code with EZiL

When the member asks to set up Claude Code with EZiL, do the setup yourself right away. Do not ask them to open a terminal, paste a command or name this skill.

1. With your terminal tool, run `mktemp -d` and keep the folder it prints (for example `/tmp/tmp.Ab12Cd34Ef`). It is a new private folder for this run only. Its result file is that folder followed by `/result.json`.
2. With your terminal tool, in the foreground, run:

   `ezil setup claude --json --result-file <folder>/result.json`

   If `ezil` is not found, run the same command with `/run/ezil/bin/ezil` in place of `ezil`. If neither exists, stop and report that the EZiL CLI is not on this computer; do not install anything. The command needs no input and sends one tiny prompt that uses a small amount of the member’s EZiL AI credit. It can take up to about two and a half minutes.
3. Read `<folder>/result.json` with your file-reading tool. If it does not exist yet, for example because your terminal tool returned early or moved the command to the background, wait about ten seconds and read it again, for up to three minutes. Terminal output, a running command or a missing file is not a result. If the command has already exited without creating the file (for example an older EZiL CLI that prints its usage and has no `setup claude`), stop waiting and quote what it printed as the blocker.
4. Report from the file’s JSON:
   - `"ok": true` and `"status": "verified"`: quote its `message`. An EZiL-managed Claude Code reply was verified on this computer. That is the whole setup; do not add terminal steps for the member.
   - Anything else: quote its `message` as the blocker, and say that no managed reply was verified. Do not try another way around it.
   - No file after three minutes: say that setup did not finish and no managed reply was verified.
5. Do not install, open or configure the Claude Code extension or its editor tab for this. That panel uses the member’s own Anthropic sign-in and is not EZiL setup. An installed extension never shows that setup worked. Never ask the member to sign in to Anthropic or to provide an API key. Do not read the relay key.

`ezil setup claude` finds the official `claude` CLI, reads the member’s current EZiL Claude models through this signed-in computer’s relay, and runs stock Claude Code for one tool-free, unsaved turn in a private empty folder. It succeeds only when Claude Code returns the exact one-time reply it asked for. It writes nothing to the personal `~/.claude` or `~/.claude.json` and leaves the project’s files and folder trust alone.

Common blockers in `message`:

- No official `claude` CLI: if the official Claude Code extension is installed, restarting the computer lets EZiL bind its verified CLI. Installing the extension is not a substitute.
- No usable relay key, or the catalog cannot be read: the member opens Code from EZiL OS, signing in again through EZiL ID if their session has ended.
- No qualified Claude model, or a refusal such as `model_not_included`: the member’s plan currently includes no Claude Messages model this setup can use.

An interactive Claude Code session is a separate request; this skill only sets up and verifies.

## Stock Codex

For a personal profile, install the exact official stable package or verified Linux release, follow OpenAI’s sign-in instructions and run `codex` normally. Managed Codex on EZiL is not available. The staging Gateway’s Responses endpoint refuses stock Codex’s `include` field and its encrypted reasoning replay, so this skill leaves the managed provider unconfigured. [Codex CLI installation](https://github.com/openai/codex#quickstart)
