// computer-update-link.test.mjs — EZiL-authored. Run: node --test shell/ezil/apps/computer-update-link.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { COMPUTER_UPDATE_LABEL, offersComputerSettings, openComputerSettings } from './computer-update-link.js';

const computer = { id: 'abcdef12-3456-4789-8abc-def012345678', name: 'Computer 1' };
const other = { id: '11111111-1111-4111-8111-111111111111', name: 'Computer 2' };

/** The registry's three functions, recording each launch; `current` is what `session.currentComputer()` answers. */
function registry ({ current = computer } = {}) {
    const launches = [];
    const settings = { app: 'settings' };
    return {
        launches, settings,
        load: async () => ({
            launch: async (id, ctx) => { launches.push({ id, ctx }); return settings; },
            launchContext: ctx => ({ ...ctx, computer: current ?? ctx.computer }),
            gestureContext: ({ historyMode: _m, view: _v, project: _p, initialTab: _t, folder: _f, folderRejected: _r, ...rest }) => rest,
        }),
    };
}

test('only Code\'s update refusal offers Settings → Computer, in the words it always had', () => {
    assert.equal(COMPUTER_UPDATE_LABEL, 'Open Settings → Computer');
    assert.equal(offersComputerSettings('computer_update_required'), true);
    for ( const reason of ['computer_rebase_required', 'timeout', 'operations_paused', 'computer_stopped', 'plan_limit', '', undefined, null] )
        assert.equal(offersComputerSettings(reason), false, String(reason));
});

test('opens Settings → Computer through the registry as a click: a pushed entry, Code\'s routing keys left behind', async () => {
    const r = registry();
    const ctx = { payload: { computer }, computer, desktopState: {}, historyMode: 'replace', view: 'full', project: { repoUrl: 'x' },
        initialTab: 'billing', folder: '/workspace' };
    const el = await openComputerSettings(ctx, computer, { load: r.load });
    assert.equal(el, r.settings);
    assert.equal(r.launches.length, 1);
    assert.equal(r.launches[0].id, 'settings');
    assert.deepEqual(r.launches[0].ctx, { payload: { computer }, computer, desktopState: {}, initialTab: 'computers' });
    assert.equal(Object.hasOwn(r.launches[0].ctx, 'historyMode'), false, 'no historyMode: app-history.js pushes the entry');
});

test('opens nothing when the current computer is not Code\'s (never switches to it), or Code has no computer', async () => {
    for ( const [name, current, asked] of [['another computer is current', other, computer], ['no computer', computer, null],
        ['an id-less computer', computer, { name: 'x' }], ['an empty id', computer, { id: '' }]] ) {
        const r = registry({ current });
        assert.equal(await openComputerSettings({ computer: current }, asked, { load: r.load }), null, name);
        assert.deepEqual(r.launches, [], name);
    }
});

test('the selection is read after the registry loads, not before', async () => {
    let current = computer;
    const r = registry();
    const load = async () => { const m = await r.load(); current = other; return { ...m, launchContext: ctx => ({ ...ctx, computer: current }) }; };
    assert.equal(await openComputerSettings({ computer }, computer, { load }), null);
    assert.deepEqual(r.launches, []);
});

test('no browser tab, page load, start or update: the helper only calls the registry', () => {
    const source = readFileSync(new URL('./computer-update-link.js', import.meta.url), 'utf8').replace(/^\s*(\/\/|\*|\/\*\*).*$/gm, '');
    for ( const banned of ['window.open', 'location', 'href', 'fetch', 'setCurrentComputer', 'userRetry', '/api/', 'trpc'] )
        assert.equal(source.includes(banned), false, banned);
});
