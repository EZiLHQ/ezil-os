import { describe, expect, it } from 'vitest';
import * as app from './boot-phases';
import * as shell from './boot-phases.shell.js';

describe.each([['app', app], ['shell', shell]] as const)('%s AWS refusal copy', (_name, boot) => {
    it.each([
        ['kill_switch', 'operations_paused', 'Your AWS computer is paused by operations', 'Only operations can resume'],
        ['aws_disabled', 'operations_paused', 'Your AWS computer is paused by operations', 'Only operations can resume'],
        ['capacity_unavailable', 'capacity_unavailable', 'No capacity in India right now', 'Try again checks availability'],
        // RETRY-118: same copy and an enabled Try again; never retried automatically.
        ['capacity_attempt_expired', 'capacity_unavailable', 'No capacity in India right now', 'Try again checks availability'],
        ['region_capacity', 'capacity_unavailable', 'No capacity in India right now', 'Try again checks availability'],
        ['max_running', 'capacity_unavailable', 'No capacity in India right now', 'Try again checks availability'],
        ['user_hours_cap', 'user_hours_cap', "Your computer reached EZiL's monthly AWS limit", "separate from your plan's time in Settings → Billing"],
        ['global_hours_cap', 'global_hours_cap', "All AWS computers reached EZiL's monthly limit", "It isn't your plan's time in Settings → Billing"],
    ] as const)('%s is terminal with truthful copy and an honest manual recheck', (errorCode, reason, title, detail) => {
        expect(boot.computeBootUiState({ requestStatus: 'error', elapsedMs: 0, errorCode })).toEqual({ kind: 'failed', reason, errorCode });
        expect(boot.isRetryableBootErrorCode(errorCode)).toBe(false);
        const copy = boot.BOOT_FAILURE_COPY[reason];
        expect(copy.title).toBe(title);
        expect(copy.body).toContain('Your files are kept.');
        expect(copy.body).toContain(detail);
        expect(copy.body).toMatch(/Try again (only )?checks/);
        expect(copy.body).not.toMatch(/retrying usually fixes|upgrade|buy more/i);
    });

    // P0 2026-11-04 (journey-920): a Premium user (about 479 h granted, about 81 h used) hit the 75 h staging
    // EZIL_AWS_USER_MONTHLY_HOURS backstop and read "This month's computer hours are used up … renew next month".
    // Their feedback recorded computerStatus (the title, trimmed and cut to 32 characters by
    // feedback/diagnostics.js) as "This month's computer hours are", the same string the fleet-wide cap gives.
    it('the per-person and fleet-wide AWS caps read as EZiL limits, never as the plan’s time, and stay distinguishable in feedback', () => {
        const user = boot.BOOT_FAILURE_COPY.user_hours_cap, fleet = boot.BOOT_FAILURE_COPY.global_hours_cap;
        expect(user.title.trim().slice(0, 32)).not.toBe(fleet.title.trim().slice(0, 32));
        for (const copy of [user, fleet]) {
            expect(`${copy.title} ${copy.body}`).not.toMatch(/used up|renew next month|you've used/i);
            expect(copy.title).toContain("EZiL's");
            expect(copy.body).toContain("plan's time in Settings → Billing");
            expect(copy.body).toContain('It resets on the 1st of next month (UTC)');
        }
        expect(user.body).toContain('Send feedback');
        expect(fleet.body).toContain('across all accounts');
    });

    it.each([undefined, 'unknown', 'worker_http_error', 'future_failure'])('%s keeps the old generic copy and retry behavior', code => {
        expect(boot.computeBootUiState({ requestStatus: 'error', elapsedMs: 0, errorCode: code as app.BootErrorCode })).toEqual(
            code ? { kind: 'failed', reason: 'unknown', errorCode: code } : { kind: 'failed', reason: 'unknown' });
        expect(boot.BOOT_FAILURE_COPY.unknown).toEqual({
            title: 'Something went wrong',
            body: "We couldn't start your computer. Try again, and if it keeps happening, let us know.",
        });
        expect(boot.isRetryableBootErrorCode(code)).toBe(true);
    });
});

// Hotfix r5 review: the server's stop hold (`stopCooldownAnswer`, compute-dispatch.ts) answers a
// hosted-app open within 60 s of a stop with `computer_stopped`. It is not a failure to re-ask
// silently (the same answer comes back) and not "Something went wrong": it says what happened.
describe.each([['app', app], ['shell', shell]] as const)('%s stop-hold copy', (_name, boot) => {
    it('computer_stopped is never retried automatically and says how to start the computer now', () => {
        expect(boot.computeBootUiState({ requestStatus: 'error', elapsedMs: 0, errorCode: 'computer_stopped' }))
            .toEqual({ kind: 'failed', reason: 'computer_stopped', errorCode: 'computer_stopped' });
        expect(boot.isRetryableBootErrorCode('computer_stopped')).toBe(false);
        const copy = boot.BOOT_FAILURE_COPY.computer_stopped;
        expect(copy.title).toBe('Your computer was just stopped');
        expect(copy.body).toContain('Your files are kept.');
        expect(copy.body).toContain('Settings → Computer');
        expect(copy.body).toContain('try again in a minute');
        expect(copy.body).not.toMatch(/retrying usually fixes|upgrade|buy more|something went wrong/i);
    });
});

// Acceptance 1.0.34: the server refuses an open whose volume is on another lower (`computer_rebase_required`)
// instead of spending a host that refuses it. The answer is the same on every re-ask until the computer is updated,
// so it is never retried silently, and the copy names the real route (Settings → Computer, which says whether the
// update can run now), never a button or a promise that trying again fixes it.
describe.each([['app', app], ['shell', shell]] as const)('%s computer update copy', (_name, boot) => {
    it('computer_rebase_required is terminal, keeps files and names the update route', () => {
        expect(boot.computeBootUiState({ requestStatus: 'error', elapsedMs: 0, errorCode: 'computer_rebase_required' }))
            .toEqual({ kind: 'failed', reason: 'computer_update_required', errorCode: 'computer_rebase_required' });
        expect(boot.isRetryableBootErrorCode('computer_rebase_required')).toBe(false);
        const copy = boot.BOOT_FAILURE_COPY.computer_update_required;
        expect(copy.title).toBe('Your computer needs an update before it can start');
        expect(copy.body).toContain('Your files are kept.');
        expect(copy.body).toContain('Settings → Computer shows whether that update can run now.');
        // A signed open retry may start the guarded update once a pause clears: Try again never claims it only checks.
        expect(copy.body).toContain('Try again checks whether your computer can open.');
        expect(copy.body).not.toMatch(/only checks|isn't automatic|keeps working|retrying usually fixes|something went wrong|upgrade your plan|buy more/i);
    });

    it('both copies are identical (app and shell parity)', () => {
        expect(boot.BOOT_FAILURE_COPY.computer_update_required).toEqual(app.BOOT_FAILURE_COPY.computer_update_required);
    });
});

// Round 6 (seam A): the Worker's terminal desktop answers (aws-preview.ts WORKER_TERMINAL). The Worker answers
// both the same on every re-ask until the host's record changes, so neither is retried silently, and each
// copy names the Troubleshoot action that changes it instead of promising that trying again helps.
// Round 6a: both name Restart computer. Restart desktop was disabled unless a desktop window was open, and has
// since been removed from Settings/tabs/troubleshoot.js (app-code lane A2), so naming it would send a Code or app
// preview open to a button that is not there.
describe.each([['app', app], ['shell', shell]] as const)('%s terminal desktop copy', (_name, boot) => {
    it.each([
        ['desktop_config_unapplied', "Your computer's desktop didn't finish setting up",
            "Your computer is running, but its desktop, which also runs Code and your app, didn't pick up its new settings in time. Use Restart computer in Settings → Troubleshoot to start it fresh, then open this again. Your files are kept."],
        ['desktop_failed', "Your computer's desktop couldn't start",
            "Your computer is running, but its desktop, which also runs Code and your app, stopped and couldn't restart. Use Restart computer in Settings → Troubleshoot. Your files are kept."],
    ] as const)('%s is never retried automatically and names Restart computer', (code, title, body) => {
        expect(boot.computeBootUiState({ requestStatus: 'error', elapsedMs: 0, errorCode: code }))
            .toEqual({ kind: 'failed', reason: code, errorCode: code });
        expect(boot.isRetryableBootErrorCode(code)).toBe(false);
        const copy = boot.BOOT_FAILURE_COPY[code];
        expect(copy).toEqual({ title, body });
        expect(copy.body).toContain('Restart computer in Settings → Troubleshoot');
        // Never the button a Code or app preview user cannot press.
        expect(`${copy.title} ${copy.body}`).not.toContain('Restart desktop');
        expect(copy.body).toContain('Your files are kept.');
        // Reads over every surface it shows on: the desktop, Code and an app preview.
        expect(copy.title).not.toMatch(/\bapps?\b|\bcode\b|preview/i);
        expect(`${copy.title} ${copy.body}`).not.toMatch(/retrying usually fixes|try again|something went wrong|instant|faster|unlimited|mumbai|minute/i);
    });
    it('the generic AWS preview refusal still gets its one silent re-ask', () => {
        expect(boot.isRetryableBootErrorCode('aws_preview_unavailable')).toBe(true);
    });
});

// Round 4 (D16-D18): the billing gate's refusals. The founder's 10-28 report showed
// `billing_size_not_allowed` as "Something went wrong" and "Error code: unknown".
describe.each([['app', app], ['shell', shell]] as const)('%s billing refusal copy', (_name, boot) => {
    it.each([
        ['billing_payment_issue', 'payment_issue', "Your payment didn't go through", 'Update your payment method in Settings → Billing to keep using your computer.'],
        ['billing_no_plan', 'plan_required', 'This configuration needs a paid plan.', 'Your files are kept.'],
        ['billing_size_not_allowed', 'plan_required', 'This configuration needs a paid plan.', 'Your files are kept.'],
        ['billing_fair_use_paused', 'fair_use_paused', 'Computer time is paused', 'Your files are kept.'],
        ['billing_allowance_exhausted', 'fair_use_paused', 'Computer time is paused', 'Your files are kept.'],
        ['billing_overage_cap_reached', 'fair_use_paused', 'Computer time is paused', 'Your files are kept.'],
        ['billing_files_on_aws', 'files_on_aws', 'Your files are on a bigger AWS (India) computer.', "That size can't open on the Free plan. Your files are kept. Upgrade to open it again."],
        ['billing_user_hours_cap', 'user_hours_cap', "Your computer reached EZiL's monthly AWS limit", 'Your files are kept.'],
        ['billing_aws_monthly_cap', 'user_hours_cap', "Your computer reached EZiL's monthly AWS limit", 'Your files are kept.'],
        ['billing_concurrent_limit', 'unknown', 'Something went wrong', "We couldn't start your computer."],
        ['billing_upgrade_pending', 'unknown', 'Something went wrong', "We couldn't start your computer."],
        ['billing_some_future_reason', 'unknown', 'Something went wrong', "We couldn't start your computer."],
    ] as const)('%s is never retried automatically, keeps its raw code and reads as %s', (errorCode, reason, title, detail) => {
        expect(boot.computeBootUiState({ requestStatus: 'error', elapsedMs: 0, errorCode: errorCode as app.BootErrorCode }))
            .toEqual({ kind: 'failed', reason, errorCode });
        expect(boot.isRetryableBootErrorCode(errorCode)).toBe(false);
        const copy = boot.BOOT_FAILURE_COPY[reason];
        expect(copy.title).toBe(title);
        expect(copy.body).toContain(detail);
    });

    it('billing_unavailable keeps the generic copy and stays retryable', () => {
        expect(boot.computeBootUiState({ requestStatus: 'error', elapsedMs: 0, errorCode: 'billing_unavailable' }))
            .toEqual({ kind: 'failed', reason: 'unknown', errorCode: 'billing_unavailable' });
        expect(boot.isRetryableBootErrorCode('billing_unavailable')).toBe(true);
    });

    it('the billing copy passes the copy guard and names no region code or city', () => {
        const banned = ['faster', 'instant', 'unlimited', 'priority', 'gpu', 'heavy use', 'gpt', 'claude', 'gemini', 'llama',
            'memory is kept', 'memory survives', 'processes keep running', 'ai included', 'includes ai', 'compute hours',
            'standard-hour', 'ap-south-1', 'mumbai'];
        for (const reason of ['payment_issue', 'plan_required', 'fair_use_paused', 'files_on_aws'] as const) {
            const text = `${boot.BOOT_FAILURE_COPY[reason].title} ${boot.BOOT_FAILURE_COPY[reason].body}`.toLowerCase();
            expect(banned.filter(term => text.includes(term))).toEqual([]);
            expect(text).not.toMatch(/moved|retrying usually fixes/);
        }
    });

    it('only an error carries a raw code: a missing or empty code adds none', () => {
        expect(boot.computeBootUiState({ requestStatus: 'error', elapsedMs: 0 })).toEqual({ kind: 'failed', reason: 'unknown' });
        expect(boot.computeBootUiState({ requestStatus: 'error', elapsedMs: 0, errorCode: '' as app.BootErrorCode }))
            .toEqual({ kind: 'failed', reason: 'unknown' });
    });
});
