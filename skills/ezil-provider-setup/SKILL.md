---
name: ezil-provider-setup
description: Use the existing EZiL Gateway relay to start stock Claude Code in a separate managed profile from a signed EZiL Code terminal. Check member models, resume a managed session, or explain stock Codex personal setup and the managed Responses limitation.
---

# EZiL Provider Setup

Extract the `ezil-provider-setup/` folder under `.github/skills/` in a trusted project opened in EZiL Code. Keep `SKILL.md` and `ezil-provider-setup.mjs` together. The skill runs in the Code assistant. If invoked from the separate EZiL Chat web app, open the member’s owned computer through the existing Open EZiL Code handoff first. [VS Code Agent Skills](https://code.visualstudio.com/docs/agents/reference/agent-skills-reference)

## Managed Claude Code

Use the terminal on the member’s signed-in, running EZiL Code computer. If their EZiL ID session has ended, have them use the normal EZiL ID sign-in flow and return to Code.

### Installed EZiL launcher

If `/usr/local/bin/ezil-cli` is installed, use `/usr/local/bin/ezil-cli status --json`. If Claude needs setup, run `/usr/local/bin/ezil-cli setup claude --json` at the member’s request, then have them launch `ezil-claude` in their terminal. Use the installed launcher’s reported state if it refuses setup.

### Portable fallback on c47

Use the bundled helper only when the product launcher is absent on c47. This release has the existing raw member catalog at `/v1/models` on the loopback relay.

1. Confirm the member wants a managed Claude session and that the Code terminal is open.
2. Run `node .github/skills/ezil-provider-setup/ezil-provider-setup.mjs list`. The helper fetches the current catalog from the existing on-computer relay and intersects it with the member’s included models. Report only the offered aliases. If no models are available, stop and show the helper’s message.
3. Start an interactive session in the member’s Code terminal with `node .github/skills/ezil-provider-setup/ezil-provider-setup.mjs launch`, or append a listed alias. Use `resume SESSION_ID [model]` to continue a managed session. The human enters prompts in the resulting terminal session.

The launcher finds an official `claude` executable on the terminal PATH or at the verified c47 host-bind path. If neither is available, use Anthropic’s exact stable release and verify its signed manifest and binary checksum before placing it on the executable PATH. Do this at the member’s request, then run `list` and `launch` again. On AWS, keep executables on the regular home or workspace filesystem. The retained VS Code profiles mount is `noexec`. [Claude Code installation and verification](https://code.claude.com/docs/en/setup)

On the retained AWS profiles mount, managed conversations and settings use `/var/lib/ezil-profiles/cli/claude`. The fallback on systems without that mount uses `~/.ezil-managed-claude`. The launcher keeps the normal shell environment and HOME, selects the managed config directory for this child, and removes conflicting vendor auth and provider overrides from that child. The personal `claude` command and OpenCode are unchanged. The per-boot relay key remains in its existing local file. Do not inspect or invoke the credential helper yourself. Stock Claude invokes it with its private subprocess pipe.

## Stock Codex

For a personal profile, install the exact official stable package or verified Linux release, follow OpenAI’s sign-in instructions and run `codex` normally. Managed Codex remains blocked by the staging Responses compatibility check, so this skill leaves its managed provider unconfigured. [Codex CLI installation](https://github.com/openai/codex#quickstart)
