// Run against the two generated local Auth accounts and a real Next.js HTTP server.
import assert from 'node:assert/strict';
import { createEzilClient, EzilError } from '../src';
import { call } from '../src/transport';
import { readFileSync } from 'node:fs';

const baseUrl = 'http://127.0.0.1:3000';
const authUrl = 'http://127.0.0.1:55321';
assert.equal(process.env.NEXT_PUBLIC_SUPABASE_URL, authUrl, 'Use app/dev:setup and its generated .env.local');
const accounts = JSON.parse(readFileSync(new URL('../../app/.local-web/accounts.json', import.meta.url), 'utf8'));
const sessions = [];
for (const account of accounts) {
    const login = await fetch(authUrl + '/auth/v1/token?grant_type=password', {
        method: 'POST',
        headers: { 'content-type': 'application/json', apikey: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY! },
        body: JSON.stringify(account), redirect: 'error', signal: AbortSignal.timeout(10_000),
    });
    assert.ok(login.ok, 'Disposable local account can sign in');
    const { access_token } = await login.json();
    assert.ok(typeof access_token === 'string');
    sessions.push({ token: access_token, client: createEzilClient({ baseUrl, token: access_token, timeoutMs: 60_000 }) });
}
const [first, second] = sessions;
assert.ok(first && second);
const owner = first.client;
const other = second.client;
const computer = await owner.computers.getOrCreateDefault();
assert.ok(computer.createdAt instanceof Date);
assert.ok((await owner.computers.list()).some(row => row.id === computer.id));
const [catalogApp] = await owner.apps.catalog();
assert.ok(catalogApp?.id);
assert.ok(Array.isArray(await owner.apps.status(computer.id)));
const hidden = (err: unknown) => err instanceof EzilError && err.code === 'NOT_FOUND' && err.status === 404;
await assert.rejects(other.computers.get(computer.id), hidden);
await assert.rejects(other.apps.status(computer.id), hidden);
await assert.rejects(other.apps.install(computer.id, catalogApp.id), hidden);
await assert.rejects(other.apps.uninstall(computer.id, catalogApp.id), hidden);
const wire = { token: second.token, fetchImpl: fetch, baseUrl, timeoutMs: 60_000 };
await assert.rejects(call('mutation', 'apps.open', { computerId: computer.id, appId: catalogApp.id }, wire), hidden);
await assert.rejects(call('query', 'apps.persistenceWarning', { computerId: computer.id }, wire), hidden);
console.log('SDK passed against the local deployment and two authenticated users.');
