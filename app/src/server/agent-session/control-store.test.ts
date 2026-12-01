/**
 * The start row every `computer.start` answer is built from. The Cloudflare wake marker never leaves as a reason, but
 * its flag must survive the mask: an explicit editor start reads it as admitted (../universe-profile/operations.ts),
 * and without it every slow wake read as pending and Profile Builder re-dispatched under a new key. Needs no database,
 * so CI runs it (editor-intent.pg.test.ts covers the same path end to end only when a test database is configured).
 */
import { describe, expect, it } from 'vitest';
import { CLOUDFLARE_WAKE_DISPATCHED, EDITOR_ADMISSION_PENDING, PROFILE_IMAGE_JOB_PREFIX, startControlView } from './control-store';

const row = (status: string, reason: string | null) => ({
    id: '00000000-0000-4000-8000-000000000001', computer_id: '00000000-0000-4000-8000-000000000002',
    status, reason, updated_at: new Date('2026-12-01T00:00:00Z'),
});

describe('startControlView', () => {
    it('masks an in-flight Cloudflare wake to a null reason and carries it as wakeDispatched', () => {
        const view = startControlView(row('starting', CLOUDFLARE_WAKE_DISPATCHED));
        expect(view).toMatchObject({ status: 'starting', reason: null, wakeDispatched: true });
    });

    it('sets the flag on no other row', () => {
        for (const [status, reason, shown] of [
            ['starting', null, null],
            ['starting', EDITOR_ADMISSION_PENDING, EDITOR_ADMISSION_PENDING],
            ['starting', 'editor_runtime_upgrade_pending', 'editor_runtime_upgrade_pending'],
            ['starting', `${PROFILE_IMAGE_JOB_PREFIX}00000000-0000-4000-8000-000000000003`, 'computer_updating'],
            ['running', null, null],
            ['running', 'editor_host_unsupported', 'editor_host_unsupported'],
            ['failed', 'readiness_unconfirmed', 'readiness_unconfirmed'],
        ] as const) {
            const view = startControlView(row(status, reason));
            expect([status, reason, view.reason, 'wakeDispatched' in view]).toEqual([status, reason, shown, false]);
        }
    });
});
