/**
 * The owner's own model credential for a `computer.start {forEditor:true}` from the verified staging Universe presenter
 * (receipts profile-os-20261130/os-editor-enrollment-contract.md). It does what an EZiL ID sign-in plus a Code open do
 * (auth/bridge.ts, `cloudflareGuacamole.codePreviewUrl`), without a browser:
 *
 *   1. `enrollAiMember` with the subject just verified from the builder's own EZiL ID ID token (best effort, as at sign-in);
 *   2. the Free starter grant (`enqueueFreeAiCreditsFor`; never throws);
 *   3. ONE owner session through the supported `generateLink` + `verifyOtp`, only for the account linked to that subject,
 *      whose refresh session is revoked at once (the Gateway verifies the access token's signature only);
 *   4. the existing signed credential push with the owner's plan models and pending-credit receipt, to the computer's
 *      own store (shared by Cloudflare and AWS; the later-expiring token wins, so a warm desktop is never interrupted).
 *
 * Never throws, and never logs, returns or keeps a token, refresh token or link hash: the answer is a fixed code.
 */
import type { AiCredentialPushResult } from '@/server/lib/ai-credential';
import type { EnrollEditorCredential } from '@/server/computer-start/start';

/**
 * One budget for the whole chain, no longer than the admission call beside it (5 s), so a cold editor start (row, gate
 * and pin, this, then the 2 s early-boot race) stays inside Universe's 10 s client timeout.
 */
export const EDITOR_CREDENTIAL_BUDGET_MS = 5_000;

export type MintOutcome = { ok: true; accessToken: string } | { ok: false; reason: 'ai_identity_mismatch' | 'ai_credential_unavailable' };

export interface EditorCredentialDeps {
    enroll: (userId: string, subject: string) => Promise<unknown>;
    freeCredits: (userId: string) => Promise<void>;
    /** generateLink + verifyOtp for exactly this account and subject, refresh session already revoked. */
    mint: (userId: string, subject: string, signal: AbortSignal) => Promise<MintOutcome>;
    includedModels: (userId: string) => Promise<readonly string[] | null | undefined>;
    creditsPending: (userId: string) => Promise<boolean | undefined>;
    push: (computerId: string, accessToken: string, includedModels: readonly string[] | null | undefined,
        creditsPending: boolean | null | undefined) => Promise<AiCredentialPushResult>;
    budgetMs?: number;
}

const REASON = (code: string) => ({ ok: false as const, reason: code });

export function editorCredential(userId: string, subject: string, deps: EditorCredentialDeps): EnrollEditorCredential {
    return async computerId => {
        const budget = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const expired = new Promise<ReturnType<typeof REASON>>(resolve => {
            timer = setTimeout(() => { budget.abort(); resolve(REASON('ai_credential_unavailable')); }, deps.budgetMs ?? EDITOR_CREDENTIAL_BUDGET_MS);
        });
        const chain = async () => {
            // The member row and its `ezil_role` claim first: GoTrue mints the session from the updated app metadata.
            await Promise.all([deps.enroll(userId, subject).catch(() => undefined), deps.freeCredits(userId).catch(() => undefined)]);
            if (budget.signal.aborted) return REASON('ai_credential_unavailable');
            const [minted, models, pending] = await Promise.all([
                deps.mint(userId, subject, budget.signal).catch((): MintOutcome => ({ ok: false, reason: 'ai_credential_unavailable' })),
                deps.includedModels(userId).catch(() => undefined),
                deps.creditsPending(userId).then(value => value ?? null).catch(() => null),
            ]);
            if (!minted.ok) return REASON(minted.reason);
            if (budget.signal.aborted) return REASON('ai_credential_unavailable');
            const pushed = await deps.push(computerId, minted.accessToken, models, pending)
                .catch((): AiCredentialPushResult => ({ ok: false, error: 'push_failed' }));
            if (pushed.ok) return { ok: true as const };
            // A token without `app_metadata.ezil_role` is refused by the Gateway: the member is not enrolled.
            return REASON(!pushed.ok && pushed.skipped === 'no_ezil_role' ? 'ai_member_not_enrolled' : 'ai_credential_unavailable');
        };
        try {
            const outcome = await Promise.race([chain().catch(() => REASON('ai_credential_unavailable')), expired]);
            console.info(JSON.stringify({ event: 'ezil_universe_editor_credential', outcome: outcome.ok ? 'pushed' : outcome.reason }));
            return outcome;
        } finally {
            clearTimeout(timer);
        }
    };
}
