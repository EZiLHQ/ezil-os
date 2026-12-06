// computer-update-link.test.mjs — EZiL-authored. Run: node --test shell/ezil/apps/computer-update-link.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { COMPUTER_UPDATE_LABEL, computerUpdateLink } from './computer-update-link.js';

const reason = 'computer_update_required';
const origin = 'https://os-staging.ezil.work';
const computerId = 'abcdef12-3456-4789-8abc-def012345678';

test('a computer that needs an update links to Settings → Computer for that computer, on the page\'s own origin', () => {
    for ( const page of [origin, 'https://os.ezil.work'] )
        assert.deepEqual(computerUpdateLink({ origin: page, reason, computerId }),
            { label: COMPUTER_UPDATE_LABEL, href: `${page}/app/settings?tab=computers&computer=${computerId}` });
    assert.equal(COMPUTER_UPDATE_LABEL, 'Open Settings → Computer');
});

test('a missing or non-canonical computer id falls back to the tab alone (never a malformed id in the link)', () => {
    for ( const bad of [undefined, null, '', 7, computerId.toUpperCase(), `${computerId}\n`, ` ${computerId}`, `${computerId}&tab=billing`,
        computerId.slice(0, -1), '../settings'] )
        assert.deepEqual(computerUpdateLink({ origin, reason, computerId: bad }),
            { label: COMPUTER_UPDATE_LABEL, href: `${origin}/app/settings?tab=computers` }, JSON.stringify(bad));
});

test('every other failure (and none) offers nothing', () => {
    for ( const other of ['timeout', 'operations_paused', 'computer_stopped', 'plan_limit', undefined] )
        assert.equal(computerUpdateLink({ origin, reason: other, computerId }), null, String(other));
    assert.equal(computerUpdateLink(), null);
});

test('a non-https, malformed or non-origin page location offers nothing', () => {
    for ( const page of ['http://os-staging.ezil.work', 'null', '', 'https://user:pw@os-staging.ezil.work',
        'https://os-staging.ezil.work/app', 'https://os-staging.ezil.work/', 'javascript:alert(1)', undefined, 7] )
        assert.equal(computerUpdateLink({ origin: page, reason, computerId }), null, String(page));
});
