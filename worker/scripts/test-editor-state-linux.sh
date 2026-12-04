#!/usr/bin/env bash
# Execute with Linux util-linux flock; no locking shim or cloud credentials.
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/editor-state.sh"
root="$(mktemp -d)"
trap 'rm -rf "$root"' EXIT
export EZIL_HOSTS_FILE="$root/hosts"
printf '127.0.0.1 localhost\n' >"$EZIL_HOSTS_FILE"
workspace="$root/workspace"
user_data="$root/user"
mkdir -p "$workspace/.ezil"
# Saved settings that already say "task.allowAutomaticTasks": "off" are restored
# byte for byte (prepare forces that one value; see the end of this script).
printf '// theme comment\n{"workbench.colorTheme":"Default Dark Modern","task.allowAutomaticTasks":"off",}\n' >"$workspace/.ezil/settings.json"
printf '// binding comment\n[{"key":"ctrl+alt+k","command":"workbench.action.files.save"}]\n' >"$workspace/.ezil/keybindings.json"
ezil_editor_prepare "$user_data" "$workspace"
cmp "$workspace/.ezil/settings.json" "$user_data/User/settings.json"
printf '// changed immediately\n{"workbench.colorTheme":"Default Dark+","task.allowAutomaticTasks":"off",}\n' >"$user_data/User/settings.json"
# Prove capture waits for the actual process lock and cannot publish early.
(
  exec 8>"$user_data/.ezil-state.lock"
  flock 8
  touch "$root/locked"
  while [ ! -f "$root/unlock" ]; do sleep 0.02; done
) &
locker=$!
while [ ! -f "$root/locked" ]; do sleep 0.02; done
(ezil_editor_capture "$user_data" "$workspace"; touch "$root/captured") &
capture=$!
sleep 0.2
[ ! -f "$root/captured" ]
touch "$root/unlock"
wait "$locker"
wait "$capture"
cmp "$workspace/.ezil/settings.json" "$user_data/User/settings.json"
# A new /tmp user-data directory restores both JSONC files from the checkpoint.
ezil_editor_prepare "$root/replacement" "$workspace"
cmp "$workspace/.ezil/settings.json" "$root/replacement/User/settings.json"
cmp "$workspace/.ezil/keybindings.json" "$root/replacement/User/keybindings.json"
# Actual failed rename keeps the saved bytes intact; no simulated copy function.
printf 'new edit' >"$user_data/User/settings.json"
original="$(cat "$workspace/.ezil/settings.json")"
mv() { return 1; }
if ezil_editor_capture "$user_data" "$workspace"; then exit 1; fi
[ "$(cat "$workspace/.ezil/settings.json")" = "$original" ]
unset -f mv
# Fresh users receive the image-owned settings and a single EZiL vendor group.
ezil_editor_prepare "$root/fresh" "$root/fresh-workspace"
node - "$root/fresh" "$(dirname "${BASH_SOURCE[0]}")/../ezil-models/models.json" <<'JS'
const assert = require('node:assert/strict'), fs = require('node:fs');
const root = process.argv[2];
const machine = JSON.parse(fs.readFileSync(root + '/Machine/settings.json', 'utf8'));
assert.equal(machine['chat.allowAnonymousAccess'], true);
assert.equal(machine['chat.disableAIFeatures'], false);
assert.equal(machine['chat.byokUtilityModelDefault'], 'mainAgent');
// Copilot's title/summary utility slots on Gemini 3.8 Flash, the model every plan includes (Free: the only one). A
// utility slot on a model the plan does not include is refused before sending, so titles and summaries would be lost.
assert.equal(machine['chat.utilityModel'], 'ezil/ezil/gemini-3.8-flash');
assert.equal(machine['chat.utilitySmallModel'], 'ezil/ezil/gemini-3.8-flash');
// The pin names Flash as a catalog-only model of provider `ezil` (<vendor ezil>/<provider>/<alias>). Configuring
// gemini-3.8-flash in the image's models.json would change its id and the pin would silently stop matching.
const shipped = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
assert.equal(shipped.providers.ezil.type, 'ezil-gateway');
assert.equal(shipped.models.some(model => model.provider === 'ezil' && String(model.model).toLowerCase() === 'gemini-3.8-flash'), false);
// No chat.defaultModel: VS Code 1.141 puts a configured default over the user's remembered model in every new or
// reloaded empty chat. The first model comes from the provider's declared default (models.json "default").
assert.equal('chat.defaultModel' in machine, false);
assert.equal(machine['telemetry.telemetryLevel'], 'off');
assert.equal(machine['github.copilot.chat.tools.viewImage.enabled'], false);
assert.equal(machine['github.copilot.chat.virtualTools.threshold'], 64);
assert.deepEqual(machine['terminal.integrated.env.linux'], { EZIL_AI_PROXY_TOKEN: null, EZIL_AI_BASE_URL: null, EZIL_EDITOR_BRIDGE_TOKEN: null, EZIL_PROFILE_EDITOR_BOOT_TOKEN: null, EZIL_CODE_BROWSER_MCP_TOKEN: null });
assert.equal(machine['task.allowAutomaticTasks'], 'off');
assert.equal(JSON.parse(fs.readFileSync(root + '/User/settings.json', 'utf8'))['task.allowAutomaticTasks'], 'off');
assert(!Object.keys(machine).some(key => /auto.?approve/i.test(key)));
assert.deepEqual(JSON.parse(fs.readFileSync(root + '/User/chatLanguageModels.json', 'utf8')), [{ name: 'EZiL', vendor: 'ezil' }]);
JS
# Hostile pre-existing Machine settings are replaced, even on a ready runtime;
# User JSONC and other vendors survive byte-for-byte / value-for-value.
cp "$root/fresh/Machine/settings.json" "$root/expected-machine.json"
printf '// user JSONC\n{"chat.disableAIFeatures":true,"editor.fontSize":17,"task.allowAutomaticTasks":"off",}\n' >"$root/fresh/User/settings.json"
cp "$root/fresh/User/settings.json" "$root/expected-user.json"
printf '{"chat.disableAIFeatures":true,"chat.allowAnonymousAccess":false}\n' >"$root/fresh/Machine/settings.json"
printf '[{"name":"Other","vendor":"openai","extra":{"keep":true}}, {"name":"custom","vendor":"ezil"}]\n' >"$root/fresh/User/chatLanguageModels.json"
ezil_editor_prepare "$root/fresh" "$root/fresh-workspace"
ezil_editor_prepare "$root/fresh" "$root/fresh-workspace"
cmp "$root/expected-machine.json" "$root/fresh/Machine/settings.json"
cmp "$root/expected-user.json" "$root/fresh/User/settings.json"
node - "$root/fresh/User/chatLanguageModels.json" <<'JS'
const assert = require('node:assert/strict'), fs = require('node:fs');
const groups = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
assert.equal(groups.length, 3);
assert.deepEqual(groups.filter(g => g.name !== 'EZiL'), [
  { name: 'Other', vendor: 'openai', extra: { keep: true } },
  { name: 'custom', vendor: 'ezil' },
]);
assert.equal(groups.filter(g => g.name === 'EZiL' && g.vendor === 'ezil').length, 1);
JS
# JSONC (comments, trailing commas) is what the workbench accepts: user groups and
# comments survive, the file is not treated as malformed, and a second run is a no-op.
printf '// mine\n[\n  {"name":"Mine","vendor":"openai"}, // keep\n]\n' >"$root/fresh/User/chatLanguageModels.json"
ezil_editor_prepare "$root/fresh" "$root/fresh-workspace"
grep -q '// keep' "$root/fresh/User/chatLanguageModels.json"
grep -q '"name":"Mine"' "$root/fresh/User/chatLanguageModels.json"
grep -q '"name":"EZiL","vendor":"ezil"' "$root/fresh/User/chatLanguageModels.json"
! ls "$root/fresh/User/"chatLanguageModels.json.invalid-* >/dev/null 2>&1
cp "$root/fresh/User/chatLanguageModels.json" "$root/jsonc-once.json"
ezil_editor_prepare "$root/fresh" "$root/fresh-workspace"
cmp "$root/jsonc-once.json" "$root/fresh/User/chatLanguageModels.json"
# Malformed input is preserved for recovery, and cannot spoof the vendor gate.
printf 'broken "vendor":"ezil"' >"$root/fresh/User/chatLanguageModels.json"
ezil_editor_prepare "$root/fresh" "$root/fresh-workspace"
[ "$(cat "$root/fresh/User/"chatLanguageModels.json.invalid-*)" = 'broken "vendor":"ezil"' ]
cmp "$root/expected-user.json" "$root/fresh/User/settings.json"
# The seed replaces symlinks atomically, without clobbering the target.
rm "$root/fresh/Machine/settings.json"
ln -s "$root/expected-user.json" "$root/fresh/Machine/settings.json"
ezil_editor_prepare "$root/fresh" "$root/fresh-workspace"
[ ! -L "$root/fresh/Machine/settings.json" ]
cmp "$root/expected-user.json" "$root/fresh/User/settings.json"
# Exactly the draft's 13 sinks, once each; developer GitHub hosts stay usable.
[ "$(wc -l <"$EZIL_HOSTS_FILE")" -eq 14 ]
[ "$(sort "$EZIL_HOSTS_FILE" | uniq -d | wc -l)" -eq 0 ]
! grep -Eq '127.0.0.1 (api\.)?github\.com$' "$EZIL_HOSTS_FILE"
grep -qx '127.0.0.1 api.githubcopilot.com' "$EZIL_HOSTS_FILE"
# /proc/version is genuinely read-only even for root; no boot failure.
EZIL_HOSTS_FILE=/proc/version seed_blocked_ai_hosts
# A project repository's tasks never run on open (build1-review-os.md #1): an
# "on" (a restored file, or an earlier Allow) is forced back to "off" on a ready
# runtime, comments and layout intact; a missing key is added last.
printf '// allowed once\n{"editor.fontSize":17,"task.allowAutomaticTasks":"on",}\n' >"$root/fresh/User/settings.json"
ezil_editor_prepare "$root/fresh" "$root/fresh-workspace"
[ "$(cat "$root/fresh/User/settings.json")" = "$(printf '// allowed once\n{"editor.fontSize":17,"task.allowAutomaticTasks":"off",}')" ]
printf '{"editor.fontSize":17}' >"$root/fresh/User/settings.json"
ezil_editor_prepare "$root/fresh" "$root/fresh-workspace"
[ "$(cat "$root/fresh/User/settings.json")" = "$(printf '{"editor.fontSize":17,\n  "task.allowAutomaticTasks": "off"\n}')" ]
printf 'Linux editor restore, checkpoint, locks, failure preservation, chat seeds and the task policy: passed\n'

# An explicit remote opt-out survives defaults refresh, snapshot and cold restore.
node -e 'const fs=require("node:fs"),p=process.argv[1],v=JSON.parse(fs.readFileSync(p));v["ezil.chatBridge.unattended"]=false;fs.writeFileSync(p,JSON.stringify(v))' "$user_data/Machine/settings.json"
ezil_editor_prepare "$user_data" "$workspace"
ezil_editor_capture "$user_data" "$workspace"
ezil_editor_prepare "$root/private-restore" "$workspace"
node -e 'const v=require(process.argv[1]);require("node:assert/strict").equal(v["ezil.chatBridge.unattended"],false)' "$root/private-restore/Machine/settings.json"
