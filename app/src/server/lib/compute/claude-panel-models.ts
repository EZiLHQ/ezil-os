/**
 * The two models "Open Claude Code with EZiL" asks for (claude-panel-intent.ts). Dependency-free, so the shell boot
 * payload can gate its endpoint key on it. Both must be on the Worker's panel allowlist
 * (`PANEL_INTENT_FOREGROUND_MODELS` / `PANEL_INTENT_SMALL_MODELS`), which refuses anything else.
 */

/** Reads only `EZIL_CLAUDE_PANEL_FOREGROUND_MODEL` and `EZIL_CLAUDE_PANEL_SMALL_MODEL`. */
export type ClaudePanelEnv = Readonly<Record<string, string | undefined>>;

export interface ClaudePanelModels {
    foreground: string;
    small: string;
}

/** The Worker's and the host's model rule (aws-panel-intent.ts MODEL, panel_intent.py MODEL_RE). */
const MODEL = /^claude-[a-z0-9][a-z0-9.-]{0,62}$/;

/** The two models, or null (the action is off) unless both are set, valid and distinct. */
export function claudePanelModels(env: ClaudePanelEnv = process.env): ClaudePanelModels | null {
    const foreground = env.EZIL_CLAUDE_PANEL_FOREGROUND_MODEL?.trim() ?? '';
    const small = env.EZIL_CLAUDE_PANEL_SMALL_MODEL?.trim() ?? '';
    return MODEL.test(foreground) && MODEL.test(small) && foreground !== small ? { foreground, small } : null;
}
