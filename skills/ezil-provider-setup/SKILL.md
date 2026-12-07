---
name: ezil-provider-setup
description: Set up Claude Code with EZiL. Use whenever the member asks to set up, connect, configure, start or use Claude Code, the claude CLI, the Claude Code panel or Claude with EZiL or their EZiL AI models, for example "setup the claude code with ezil". It runs the EZiL CLI already on this EZiL OS computer to check for one real EZiL-managed reply from the claude CLI without any Anthropic sign-in, or the exact blocker, then tells the member how to turn on the Claude Code panel in the editor with Open Claude Code with EZiL. Also answers stock Codex status.
---

# Set up Claude Code with EZiL

When the member asks to set up Claude Code with EZiL, do the setup yourself right away. Do not ask them to open a terminal, paste a command or name this skill.

1. With your terminal tool, run `mktemp -d` and keep the folder it prints (for example `/tmp/tmp.Ab12Cd34Ef`). It is a new private folder for this run only. Its result file is that folder followed by `/result.json`.
2. With your terminal tool, in the foreground, run:

   `ezil setup claude --json --result-file <folder>/result.json`

   If `ezil` is not found, run the same command with `/run/ezil/bin/ezil` in place of `ezil`. If neither exists, stop and report that the EZiL CLI is not on this computer; do not install anything. The command needs no input and sends one tiny prompt that uses a small amount of the member’s EZiL AI credit. It can take up to about two and a half minutes.
3. Read `<folder>/result.json` with your file-reading tool. If it does not exist yet, for example because your terminal tool returned early or moved the command to the background, wait about ten seconds and read it again, for up to three minutes. Terminal output, a running command or a missing file is not a result. If the command has already exited without creating the file (for example an older EZiL CLI that prints its usage and has no `setup claude`), stop waiting and quote what it printed as the blocker.
4. Work out the CLI check from the file’s JSON:
   - `"ok": true` and `"status": "verified"`: quote its `message`. One EZiL-managed reply came from the `claude` CLI on this computer. It says nothing about the Claude Code panel in the editor. Do not add terminal steps for the member.
   - Anything else: quote its `message` as the blocker, and say that no managed reply was verified. Do not try another way around it.
   - No file after three minutes: say that the CLI check did not finish and no managed reply was verified.
5. Then, whatever step 4 found, tell the member how to use the Claude Code panel in the editor with EZiL. The panel runs on EZiL only after the member chooses **Open Claude Code with EZiL** themselves: the **Claude Code with EZiL** button in the title bar of this computer’s Code window in EZiL OS. Never start it for them: do not call EZiL OS or its API for it and do not click anything. With your terminal tool, run:

   `test -S /run/ezil/claude-panel/panel.sock && echo on || echo off`

   - `on`: Claude Code with EZiL is on for this computer. The member opens the Claude Code panel in the editor and sends a message. If the panel shows a sign-in screen, they close it and open it again.
   - `off`: the member chooses **Open Claude Code with EZiL** first, waits a few seconds, then opens the Claude Code panel and sends a message. If that button is not there, Claude Code with EZiL is not available on this computer yet; say so.

   Do not install, open or configure the Claude Code extension, its settings or its process wrapper. Never ask the member to sign in to Anthropic or to provide an API key, and never present the panel’s own sign-in screen as EZiL setup. Do not read the relay key.
6. Report the two results apart, never one as the other:
   - **CLI check:** the result from step 4.
   - **Editor panel:** not verified yet. It works only once a reply appears in the Claude Code panel itself; a CLI reply or an installed extension never shows that.

`ezil setup claude` finds the official `claude` CLI, reads the member’s current EZiL Claude models through this signed-in computer’s relay, and runs stock Claude Code for one tool-free, unsaved turn in a private empty folder. It succeeds only when Claude Code returns the exact one-time reply it asked for. It writes nothing to the personal `~/.claude` or `~/.claude.json` and leaves the project’s files and folder trust alone.

Common blockers in `message`:

- No official `claude` CLI: if the official Claude Code extension is installed, restarting the computer lets EZiL bind its verified CLI. Installing the extension is not a substitute.
- No usable relay key, or the catalog cannot be read: the member opens Code from EZiL OS, signing in again through EZiL ID if their session has ended.
- No qualified Claude model, or a refusal such as `model_not_included`: the member’s plan currently includes no Claude Messages model this setup can use.

An interactive Claude Code session is a separate request; this skill only sets up and verifies.

## Stock Codex

For a personal profile, install the exact official stable package or verified Linux release, follow OpenAI’s sign-in instructions and run `codex` normally. That is the member’s own ChatGPT sign-in and EZiL does not change it. Managed Codex on EZiL, meaning Codex on the member’s EZiL models without a ChatGPT sign-in, is not offered on this computer yet. Do not write a Codex `model_provider`, `config.toml`, catalog or API key yourself, and do not try to set it up through the terminal. If the member asks, say it is not available on this computer yet, and that the Codex panel’s own sign-in is their ChatGPT account, not EZiL. [Codex CLI installation](https://github.com/openai/codex#quickstart)
