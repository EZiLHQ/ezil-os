import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { test, beforeEach, afterEach } from 'node:test';
import { EXPLICIT_FILES, sha256, parseArgs, run } from './billing-staging-schema.mjs';
import { OVERRIDE_FILE, OVERRIDE_SHA256, eventTriggerDigest, NATIVE_SQL_PINS } from './billing-production-native.mjs';
import { buildOverrideTransaction, parseOverrideEvidence, loadOverrideSource, runOperatorOverrides, COUNT_KEYS } from './billing-operator-overrides.mjs';
import { ENTITLEMENTS, EVENTS, EXPECTED, catalogSQL, literal } from './billing-operator-overrides-catalog.mjs';

// In-memory SQL only. This test never opens a network/database connection, reads
// credentials, invokes a provider, or accepts an existing database/container.
const modulePath = process.env.OVERRIDE_PGLITE_MODULE;
const { PGlite } = await import(modulePath ? pathToFileURL(modulePath).href : '@electric-sql/pglite');
const ROOT = new URL('../../', import.meta.url);
const LOG = 'public.ezil_staging_schema_log';
const prerequisiteFiles = ['0019_operator_entitlements', '0020_operator_refusal_receipts', '0023_operator_issued_by'].map(n => `app/drizzle/${n}.sql`);
const legacyFiles = EXPLICIT_FILES.map(file => ({ file, sha256: sha256(readFileSync(new URL(file, ROOT))) }));
const options = { target: 'aws-production', expectRole: 'postgres', expectDatabase: 'template1', legacyFiles };
const noTriggers = sha256('[]');
const modeArgs = ['--operator-access-overrides', '--target', 'aws-production', '--expect-system-id', '123', '--expect-role', 'postgres', '--expect-database', 'template1'];
let pg;
// Only SQLSTATE escapes an SQL error. Do not let a test reporter echo raw rows.
async function sql(statement) {
    try { return await pg.exec(statement); } catch (error) { throw new Error('Synthetic SQL refused: ' + (error.code ?? 'unknown')); }
}
async function one(statement) { return (await sql(statement)).at(-1).rows[0]; }
async function fixture() {
    await sql('DROP SCHEMA IF EXISTS public CASCADE; DROP SCHEMA IF EXISTS auth CASCADE; CREATE SCHEMA public; CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY);');
    await sql(`CREATE TABLE ${LOG}(file text PRIMARY KEY,sha256 text NOT NULL,mode text NOT NULL,applied_at timestamptz NOT NULL DEFAULT now());`);
    for (const file of prerequisiteFiles) {
        const source = readFileSync(new URL(file, ROOT), 'utf8');
        await sql(source);
        await sql(`INSERT INTO ${LOG}(file,sha256,mode) VALUES (${literal(file)},${literal(sha256(source))},'apply');`);
    }
}
async function evidenceFromResults(results, readOnly) {
    const records = results.flatMap(r => r.rows);
    assert.equal(records.length, 1, 'exactly one internal count envelope');
    return parseOverrideEvidence(records[0].jsonb_build_object, readOnly);
}
async function transaction(mode = 'plan', extra = {}, transform = s => s) {
    const t = buildOverrideTransaction({ ...options, mode, expectEventTriggerSha256: noTriggers, ...extra });
    await sql(t.readOnly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;' : 'BEGIN;');
    try {
        const results = await sql(transform(t.sql));
        const evidence = await evidenceFromResults(results, t.readOnly);
        await sql('COMMIT;');
        return evidence;
    } catch (error) { await sql('ROLLBACK;'); throw error; }
}
async function stateHash() {
    const state = await sql(`SET search_path=pg_catalog,public;
        SELECT to_jsonb(t) FROM ${ENTITLEMENTS} t ORDER BY ref;
        SELECT to_jsonb(t) FROM ${EVENTS} t ORDER BY id;
        SELECT to_jsonb(t) FROM ${LOG} t ORDER BY file;
        ${catalogSQL(ENTITLEMENTS)}; ${catalogSQL(EVENTS)};
        SELECT c.oid,c.relname FROM pg_class c WHERE c.relnamespace='public'::regnamespace ORDER BY c.relname;
        SELECT oid,conname FROM pg_constraint WHERE conrelid IN ('${ENTITLEMENTS}'::regclass,'${EVENTS}'::regclass) ORDER BY conname;`);
    return sha256(JSON.stringify(state.map(x => x.rows)));
}
const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
async function grant(n, { user = n, override, sku = 'standard_monthly_v3', start = "now()-interval '1 day'", end = 'NULL', ended = 'NULL' } = {}) {
    await sql(`INSERT INTO auth.users VALUES ('${id(user)}') ON CONFLICT DO NOTHING;
      INSERT INTO ${ENTITLEMENTS}(ref,user_id,account_public_id,sku,revision,starts_at,ends_at,ended_at${override === undefined ? '' : ',access_override'})
      VALUES ('osg-${id(n)}','${id(user)}','${id(user)}',${literal(sku)},1,${start},${end},${ended}${override === undefined ? '' : ','+override});`);
}
async function audit() {
    await sql(`INSERT INTO ${EVENTS}(id,command_id,payload_sha256,action,assignment_ref,revision,user_id,operator_via,operator_actor,sender_kid,reason,result)
      VALUES ('${id(90)}','${id(91)}',repeat('a',64),'assign','osg-${id(1)}',1,'${id(1)}','synthetic','anonymous','synthetic','synthetic','{"outcome":"applied"}'),
      ('${id(92)}','${id(93)}',repeat('b',64),'assign',NULL,NULL,'${id(1)}','synthetic','anonymous','synthetic','synthetic','{"outcome":"refused"}');`);
}
async function rejectUnchanged(extra = {}, transform) {
    const beforeHash = await stateHash();
    await assert.rejects(transaction('plan', extra, transform), /Synthetic SQL refused/);
    await assert.rejects(transaction('apply', extra, transform), /Synthetic SQL refused/);
    assert.equal(await stateHash(), beforeHash, 'catalog OIDs, rows, and immutable receipts unchanged');
}
beforeEach(async () => {
    pg = new PGlite();
    await sql('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE synthetic_owner; CREATE ROLE supabase_admin;');
    await fixture();
});
afterEach(async () => { await pg.close(); });

test('empty old/default shape: plan is read only, exact pinned apply and replay are atomic', async () => {
    assert.equal(sha256(loadOverrideSource()), OVERRIDE_SHA256);
    assert.equal(EXPLICIT_FILES.includes(OVERRIDE_FILE), false);
    const initial = await stateHash();
    const plan = await transaction();
    assert.equal(plan.availability, 'not-installed');
    assert.ok(COUNT_KEYS.every(k => plan.counts[k] === '0'));
    assert.equal(await stateHash(), initial);
    await transaction('apply');
    const installed = await transaction();
    assert.equal(installed.availability, 'installed');
    const expected = await one(`${catalogSQL(ENTITLEMENTS)};`);
    assert.equal(sha256(JSON.stringify(expected.jsonb_build_object)), sha256(JSON.stringify(EXPECTED.installed)));
    const committed = await stateHash();
    await transaction('apply');
    assert.equal(await stateHash(), committed, 'replay does not replace objects or receipts');
});

test('ordinary assignments and both audit outcomes survive exact DDL; append-only remains effective', async () => {
    await grant(1); await audit();
    const data = async () => sha256(JSON.stringify((await sql(`SELECT to_jsonb(t)-'access_override' FROM ${ENTITLEMENTS} t ORDER BY ref; SELECT to_jsonb(t) FROM ${EVENTS} t ORDER BY id;`)).map(r => r.rows)));
    const beforeHash = await data();
    const observed = await transaction('apply');
    assert.equal(observed.counts.ordinary_active, '1');
    assert.equal(await data(), beforeHash);
    assert.equal((await one(`SELECT count(*)::text AS n FROM ${ENTITLEMENTS} WHERE access_override=false;`)).n, '1');
    await assert.rejects(sql(`UPDATE ${EVENTS} SET reason='synthetic change';`), /P0001/);
    await assert.rejects(sql(`DELETE FROM ${EVENTS};`), /P0001/);
});

test('active Free/paid, coexisting slots, exact expiry/start, future, ended, and until-revoked counts', async () => {
    await transaction('apply');
    // Set read-only after seeding, inside this same repeatable-read transaction,
    // so equality to now() is exact (no JS clock, sleep, or approximate boundary).
    await sql('BEGIN ISOLATION LEVEL REPEATABLE READ;');
    try {
        await grant(1, { override: true, sku: 'free_v3', start: 'now()' });
        await grant(2, { override: true, sku: 'premium_monthly_v3', end: "now()+interval '1 hour'" });
        await grant(3, { override: true, end: 'now()' });
        await grant(4, { override: true, start: "now()+interval '1 hour'" });
        await grant(5, { override: true, ended: 'now()' });
        await grant(6, { override: true, sku: 'free_v3', end: "now()-interval '1 hour'" });
        await grant(11, { user: 1, override: false });
        await grant(12, { user: 2, override: false, end: 'now()' });
        await grant(13, { user: 4, override: false, start: "now()+interval '2 hours'" });
        await grant(14, { override: false, ended: 'now()' });
        await sql('SET TRANSACTION READ ONLY;');
        const t = buildOverrideTransaction({ ...options, mode: 'plan' });
        const proof = await evidenceFromResults(await sql(t.sql), true);
        const expected = [6,5,1,1,2,1,1,2,1,4,3,1,1,1,1,2,3,1];
        assert.deepEqual(COUNT_KEYS.map(k => proof.counts[k]), expected.map(String));
        await sql('COMMIT;');
    } catch (e) { await sql('ROLLBACK;'); throw e; }
    // A new apply independently rechecks an installed schema with active grants.
    const beforeHash = await stateHash();
    await transaction('apply');
    assert.equal(await stateHash(), beforeHash);
});

test('read-only plan really refuses DML and DDL in PostgreSQL', async () => {
    const beforeHash = await stateHash();
    for (const write of [`INSERT INTO ${LOG}(file,sha256,mode) VALUES ('synthetic',repeat('a',64),'apply');`,
        `ALTER TABLE ${ENTITLEMENTS} ADD COLUMN forbidden integer;`]) {
        await assert.rejects(transaction('plan', {}, s => s+write), /25006/);
        assert.equal(await stateHash(), beforeHash);
    }
});

test('wrong expected role/database, failed SET, and ineffective transaction settings refuse', async () => {
    await rejectUnchanged({ expectRole: 'supabase_admin' });
    await rejectUnchanged({ expectDatabase: 'synthetic_other' });
    await rejectUnchanged({}, s => s.replace("SET LOCAL lock_timeout='5s'", "SET LOCAL lock_timeout='not-a-timeout'"));
    await rejectUnchanged({}, s => s.replace('SET LOCAL row_security=off', 'SET LOCAL row_security=on'));
    const t = buildOverrideTransaction({ ...options, mode: 'plan' });
    await sql('BEGIN;');
    await assert.rejects(sql(t.sql), /P0001/);
    await sql('ROLLBACK;');
});

const mutations = [
    ['missing prerequisite receipt', `DELETE FROM ${LOG} WHERE file LIKE '%0020%';`],
    ['baseline prerequisite', `UPDATE ${LOG} SET mode='baseline' WHERE file LIKE '%0019%';`],
    ['wrong historical checksum', `UPDATE ${LOG} SET sha256=repeat('0',64) WHERE file LIKE '%0019%';`],
    ['unknown receipt (including unrepaired 0034)', `INSERT INTO ${LOG}(file,sha256,mode) VALUES ('app/drizzle/0034_unreviewed.sql',repeat('0',64),'apply');`],
    ['partial native receipt set', `INSERT INTO ${LOG}(file,sha256,mode) VALUES ('app/drizzle/0029_native_session_operations.sql','${NATIVE_SQL_PINS['app/drizzle/0029_native_session_operations.sql']}','apply');`],
    ['disabled RLS', `ALTER TABLE ${ENTITLEMENTS} DISABLE ROW LEVEL SECURITY;`],
    ['forced RLS', `ALTER TABLE ${ENTITLEMENTS} FORCE ROW LEVEL SECURITY;`],
    ['wrong owner', `ALTER TABLE ${ENTITLEMENTS} OWNER TO synthetic_owner;`],
    ['browser read', `GRANT SELECT ON ${ENTITLEMENTS} TO authenticated;`],
    ['PUBLIC read', `GRANT SELECT ON ${ENTITLEMENTS} TO PUBLIC;`],
    ['browser column read', `GRANT SELECT(sku) ON ${ENTITLEMENTS} TO anon;`],
    ['writable receipts', `GRANT UPDATE ON ${LOG} TO authenticated;`],
    ['column-writable receipts', `GRANT UPDATE(mode) ON ${LOG} TO authenticated;`],
    ['receipt RLS', `ALTER TABLE ${LOG} ENABLE ROW LEVEL SECURITY;`],
    ['unexpected receipt CHECK', `ALTER TABLE ${LOG} ADD CONSTRAINT synthetic_extra CHECK(length(file)>0);`],
    ['unexpected receipt default', `ALTER TABLE ${LOG} ALTER COLUMN mode SET DEFAULT 'apply';`],
    ['wrong audit function', `CREATE OR REPLACE FUNCTION public.ezil_operator_entitlement_events_append_only() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;`],
    ['disabled audit trigger', `ALTER TABLE ${EVENTS} DISABLE TRIGGER ezil_operator_entitlement_events_append_only;`],
    ['audit client read', `GRANT SELECT ON ${EVENTS} TO anon;`],
    ['wrong ordinary CHECK', `ALTER TABLE ${ENTITLEMENTS} DROP CONSTRAINT ezil_operator_entitlements_sku_check; ALTER TABLE ${ENTITLEMENTS} ADD CONSTRAINT ezil_operator_entitlements_sku_check CHECK(sku<>'free_v3');`],
    ['additional sku CHECK must never be dropped', `ALTER TABLE ${ENTITLEMENTS} ADD CONSTRAINT unrelated_sku CHECK (length(sku)>0);`],
    ['wrong index predicate', `DROP INDEX public.ezil_operator_entitlements_one_live; CREATE UNIQUE INDEX ezil_operator_entitlements_one_live ON ${ENTITLEMENTS}(user_id) WHERE ends_at IS NULL;`],
    ['nonunique index', `DROP INDEX public.ezil_operator_entitlements_one_live; CREATE INDEX ezil_operator_entitlements_one_live ON ${ENTITLEMENTS}(user_id) WHERE ended_at IS NULL;`],
    ['invalid old index', `UPDATE pg_index SET indisvalid=false WHERE indexrelid='public.ezil_operator_entitlements_one_live'::regclass;`],
    ['partial column', `ALTER TABLE ${ENTITLEMENTS} ADD COLUMN access_override boolean NOT NULL DEFAULT false;`],
    ['wrong column type', `ALTER TABLE ${ENTITLEMENTS} ALTER COLUMN revision TYPE bigint;`],
    ['wrong column collation', `ALTER TABLE ${ENTITLEMENTS} ALTER COLUMN sku TYPE text COLLATE "C";`],
    ['index-name collision on unrelated relation', `CREATE TABLE public.synthetic_collision(id integer); CREATE INDEX ezil_operator_entitlements_one_live_grant ON public.synthetic_collision(id);`],
    ['last-index name collision', `CREATE TABLE public.ezil_operator_entitlements_one_live_override(id integer);`],
];
for (const [label, mutation] of mutations) test('refuses '+label+' without modifying existing data or objects', async () => {
    await grant(1); await audit(); await sql(mutation);
    try { await rejectUnchanged(); } finally {
        // Catalog fault injection is confined to this disposable engine. Repair
        // its synthetic flag so PostgreSQL can drop the fixture on the next test.
        if (label === 'invalid old index') await sql("UPDATE pg_index SET indisvalid=true WHERE indexrelid='public.ezil_operator_entitlements_one_live'::regclass;");
    }
});

test('missing prerequisite table is unknown, never assumed zero', async () => {
    await sql(`DROP TABLE ${EVENTS};`);
    await assert.rejects(transaction(), /42P01/);
    await assert.rejects(transaction('apply'), /42P01/);
});

test('installed without receipt, receipt without schema, wrong receipt mode/hash and replay drift refuse', async () => {
    await sql(loadOverrideSource());
    await rejectUnchanged();
    await fixture();
    await sql(`INSERT INTO ${LOG}(file,sha256,mode) VALUES (${literal(OVERRIDE_FILE)},${literal(OVERRIDE_SHA256)},'apply');`);
    await rejectUnchanged();
    await fixture(); await transaction('apply');
    const changed = [
        `UPDATE ${LOG} SET mode='baseline' WHERE file=${literal(OVERRIDE_FILE)};`,
        `UPDATE ${LOG} SET sha256=repeat('0',64) WHERE file=${literal(OVERRIDE_FILE)};`,
        `ALTER TABLE ${ENTITLEMENTS} ALTER COLUMN access_override SET DEFAULT true;`,
        `DROP INDEX public.ezil_operator_entitlements_one_live_override;`,
        `ALTER TABLE ${ENTITLEMENTS} DROP CONSTRAINT ezil_operator_entitlements_sku_kind;`,
    ];
    for (const statement of changed) {
        await fixture(); await transaction('apply'); await sql(statement); await rejectUnchanged();
    }
});

async function eventHook(body, event = 'ddl_command_end') {
    await sql(`CREATE FUNCTION public.synthetic_ddl_hook() RETURNS event_trigger LANGUAGE plpgsql AS $hook$ BEGIN ${body} END $hook$;
      CREATE EVENT TRIGGER synthetic_ddl_hook ON ${event} EXECUTE FUNCTION public.synthetic_ddl_hook();`);
    return Object.values(await one(eventTriggerDigest+';'))[0];
}
const hasColumn = "EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='public.ezil_operator_entitlements'::regclass AND attname='access_override' AND NOT attisdropped)";
const hasCheck = "EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.ezil_operator_entitlements'::regclass AND conname='ezil_operator_entitlements_sku_kind')";
const noOldCheck = "NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.ezil_operator_entitlements'::regclass AND conname='ezil_operator_entitlements_sku_check')";
const boundaries = [
    ['before first DDL', 'true', 'ddl_command_start'],
    ['after column', hasColumn],
    ['after new CHECK', hasCheck],
    ['after legacy CHECK removal', noOldCheck],
    ['after ordinary index', "to_regclass('public.ezil_operator_entitlements_one_live_grant') IS NOT NULL"],
    ['after old index removal', "to_regclass('public.ezil_operator_entitlements_one_live') IS NULL"],
    ['after final override index', "to_regclass('public.ezil_operator_entitlements_one_live_override') IS NOT NULL"],
];
for (const [label, condition, event] of boundaries) test('atomic rollback '+label+' preserves old indexes/CHECKs/OIDs and rows', async () => {
    await grant(1); await audit();
    const pin = await eventHook(`IF ${condition} THEN RAISE EXCEPTION 'synthetic failure'; END IF;`, event);
    const beforeHash = await stateHash();
    await assert.rejects(transaction('apply', { expectEventTriggerSha256: pin }), /P0001/);
    assert.equal(await stateHash(), beforeHash);
    await sql('DROP EVENT TRIGGER synthetic_ddl_hook;');
});

test('failures immediately before and after receipt insert, and after postflight, roll back the exact DDL', async () => {
    await grant(1); await audit();
    const fail = "RAISE EXCEPTION 'synthetic receipt failure';";
    const insert = `INSERT INTO ${LOG} (file,sha256,mode) VALUES (${literal(OVERRIDE_FILE)},${literal(OVERRIDE_SHA256)},'apply');`;
    for (const transform of [s => s.replace(insert, fail+insert), s => s.replace(insert, insert+fail),
        s => s+"DO $$ BEGIN RAISE EXCEPTION 'synthetic postflight failure'; END $$;"]) {
        const beforeHash = await stateHash();
        await assert.rejects(transaction('apply', {}, transform), /P0001/);
        assert.equal(await stateHash(), beforeHash);
    }
    const beforeHash = await stateHash();
    await assert.rejects(transaction('apply', {}, s => s.replace(insert, insert+insert)), /23505/);
    assert.equal(await stateHash(), beforeHash, 'actual receipt uniqueness failure rolls back DDL');
});

test('apply rechecks changed event trigger inventory and data effects under its own locks', async () => {
    await grant(1); await audit();
    await transaction();
    const pin = await eventHook(`IF ${hasColumn} THEN UPDATE ${ENTITLEMENTS} SET revision=revision+1; END IF;`);
    const beforeHash = await stateHash();
    await assert.rejects(transaction('apply'), /P0001/);
    await assert.rejects(transaction('apply', { expectEventTriggerSha256: pin }), /P0001/);
    assert.equal(await stateHash(), beforeHash);
    await sql('DROP EVENT TRIGGER synthetic_ddl_hook;');
});

test('postflight detects event-trigger edits to existing audit and schema receipts', async () => {
    await grant(1); await audit();
    for (const mutation of [`TRUNCATE ${EVENTS};`, `UPDATE ${LOG} SET applied_at=applied_at+interval '1 second';`]) {
        const pin = await eventHook(`IF ${hasColumn} THEN ${mutation} END IF;`);
        const beforeHash = await stateHash();
        await assert.rejects(transaction('apply', { expectEventTriggerSha256: pin }), /P0001/);
        assert.equal(await stateHash(), beforeHash);
        await sql('DROP EVENT TRIGGER synthetic_ddl_hook; DROP FUNCTION public.synthetic_ddl_hook();');
    }
});

test('CLI is exclusive and cannot baseline 0038 or broaden --only/default apply', () => {
    assert.equal(parseArgs(['plan', ...modeArgs]).operatorOverrides, true);
    for (const args of [ ['baseline', OVERRIDE_FILE, '--yes', ...modeArgs], ['apply', ...modeArgs],
        ['apply', '--yes', ...modeArgs], ['plan', ...modeArgs, '--native-production'],
        ['plan', ...modeArgs, '--only', OVERRIDE_FILE], ['plan', ...modeArgs, '--harden-receipt-acl'],
        ['plan', ...modeArgs, '--operator-access-overrides'], ['rollback-preflight'],
        ['plan', ...modeArgs, '--expect-event-trigger-sha256', noTriggers] ]) assert.throws(() => parseArgs(args));
    const messages = [], calls = [];
    const rc = run(['baseline', OVERRIDE_FILE, '--yes', '--target','aws-production','--expect-system-id','123'], {
        env: { BILLING_STAGING_DATABASE_URL: 'postgres://postgres@127.0.0.1:5432/template1' },
        spawnSyncImpl: (...args) => { calls.push(args); throw new Error('must not connect'); }, write: m => messages.push(m) });
    assert.equal(rc, 1); assert.equal(calls.length, 0);
});

test('production and preview use the existing pinned psql wrapper; generated plan SETs execute in the intended transaction', async () => {
    const proof = await transaction();
    for (const target of ['aws-production', 'aws-preview']) {
        const calls = [], output = [];
        const args = modeArgs.map(v => v === 'aws-production' ? target : v);
        const rc = run(['plan', ...args], {
            env: { BILLING_STAGING_DATABASE_URL: `postgres://postgres@127.0.0.1:${target === 'aws-preview' ? '15432' : '5432'}/template1`,
                PGHOSTADDR: 'forbidden', PGOPTIONS: '-c role=forbidden' },
            write: m => output.push(m), spawnSyncImpl: (command, parameters, settings) => {
                assert.equal(command, 'psql'); assert.equal(settings.env.PGHOSTADDR, undefined); assert.equal(settings.env.PGOPTIONS, undefined);
                calls.push(parameters); return { status: 0, stdout: JSON.stringify(proof), stderr: '' };
            },
        });
        assert.equal(rc, 0); assert.equal(calls.length, 1);
        const parameters = calls[0];
        for (const flag of ['-X','--no-password','--single-transaction','ON_ERROR_STOP=1']) assert.ok(parameters.includes(flag));
        const commands = parameters.flatMap((v,i) => v === '-c' ? [parameters[i+1]] : []);
        assert.match(commands[0], /^SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY/);
        assert.match(commands[1], /pg_control_system/);
        // Substitute only the expected synthetic system id, never the guard.
        const systemId = Object.values(await one('SELECT system_identifier::text FROM pg_control_system();'))[0];
        await sql('BEGIN;');
        try {
            const results = await sql(commands.join('\n').replace("E'123'",literal(systemId)));
            await evidenceFromResults(results, true); await sql('COMMIT;');
        } catch(e) { await sql('ROLLBACK;'); throw e; }
        await sql('BEGIN;');
        await assert.rejects(sql(commands.join('\n')), /P0001/);
        await sql('ROLLBACK;');
        assert.ok(output.every(s => !s.startsWith('{') && !s.includes('osg-')));
    }
});

test('availability is strict and no raw error, unexpected record, or unknown count is emitted as zero', async () => {
    const proof = await transaction();
    for (const output of ['', '[]', 'null', JSON.stringify({ ...proof, counts: {} }), JSON.stringify({ ...proof, extra: 'row value' }),
        JSON.stringify({ ...proof, counts: { ...proof.counts, overrides_set: null } }), JSON.stringify(proof)+'\nrow value',
        JSON.stringify({ ...proof, attestation: { ...proof.attestation, read_only: 'off' } }),
        JSON.stringify({ ...proof, counts: { ...proof.counts, overrides_set: '1' } })]) {
        assert.throws(() => parseOverrideEvidence(output, true));
        const messages = [];
        assert.equal(runOperatorOverrides({ ...options, mode: 'plan', psql: () => output, emit: m => messages.push(m) }), 1);
        assert.deepEqual(messages.length, 1); assert.match(messages[0], /availability=unknown; HOLD/);
        assert.doesNotMatch(messages[0], /row value|overrides_set=0/);
    }
    const messages=[];
    assert.equal(runOperatorOverrides({ ...options, mode:'plan', psql:()=>{throw new Error('secret raw row error');}, emit:m=>messages.push(m) }),1);
    assert.doesNotMatch(messages.join('\n'), /secret raw row error/);
});

test('rollback preflight holds regardless of zero or active override counts', async () => {
    for (const installed of [false,true]) {
        if(installed) { await transaction('apply'); await grant(1,{override:true,sku:'free_v3'}); }
        const proof = await transaction('rollback-preflight');
        const messages = [];
        assert.equal(runOperatorOverrides({ ...options, mode:'rollback-preflight', psql:()=>JSON.stringify(proof), emit:m=>messages.push(m) }),2);
        assert.match(messages.at(-1), /compatible-reader target is required regardless of counts/);
    }
});

test('actual session permission failure refuses; lock SQL executes with PGlite inventory limitation explicit', async t => {
    await sql('SET SESSION AUTHORIZATION supabase_admin;');
    await assert.rejects(transaction('plan', { expectRole:'supabase_admin' }), /P0001|42501/);
    await sql('SET SESSION AUTHORIZATION postgres;');
    for (const mode of ['plan','apply']) {
        const generated=buildOverrideTransaction({...options, mode, expectEventTriggerSha256:noTriggers});
        await sql(generated.readOnly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;' : 'BEGIN;');
        try {
            await evidenceFromResults(await sql(generated.sql),generated.readOnly);
            const locks = generated.readOnly ? [[LOG,'AccessShareLock'],[ENTITLEMENTS,'AccessShareLock'],[EVENTS,'AccessShareLock']]
                : [[LOG,'ShareRowExclusiveLock'],[ENTITLEMENTS,'AccessExclusiveLock'],[EVENTS,'ShareLock']];
            const inventory = await one('SELECT count(*)::int AS n FROM pg_locks WHERE pid=pg_backend_pid();');
            // PGlite 0.3.16 executes LOCK but reports an empty pg_locks inventory.
            // Never represent this as multibackend lock/timeout qualification.
            if (inventory.n === 0) {
                t.diagnostic('PGlite lock inventory unavailable; cross-session locking remains unqualified.');
                assert.ok(generated.sql.includes(generated.readOnly ? 'IN ACCESS SHARE MODE;' : 'IN ACCESS EXCLUSIVE MODE;'));
            } else for(const [table,lock] of locks) await sql(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_locks
                WHERE pid=pg_backend_pid() AND relation='${table}'::regclass AND mode='${lock}' AND granted)
                THEN RAISE EXCEPTION 'synthetic lock not held'; END IF; END $$;`);
            if(!generated.readOnly && inventory.n > 0) await sql("DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_locks WHERE pid=pg_backend_pid() AND locktype='advisory' AND granted) THEN RAISE EXCEPTION 'synthetic advisory lock missing'; END IF; END $$;");
            await sql('COMMIT;');
        } catch(e) { await sql('ROLLBACK;'); throw e; }
    }
});

test('actual generated psql apply includes the system pin, DDL and receipt in one transaction', async () => {
    const proof=await transaction('apply');
    await fixture();
    const calls=[], output=[];
    assert.equal(run(['apply','--yes',...modeArgs,'--expect-event-trigger-sha256',noTriggers], {
        env:{BILLING_STAGING_DATABASE_URL:'postgres://postgres@127.0.0.1:5432/template1'}, write:m=>output.push(m),
        spawnSyncImpl:(_command,args)=>{calls.push(args);return {status:0,stdout:JSON.stringify(proof),stderr:''};},
    }),0);
    assert.equal(calls.length,1); assert.ok(calls[0].includes('--single-transaction'));
    const commands=calls[0].flatMap((v,i)=>v==='-c'?[calls[0][i+1]]:[]);
    const systemId=Object.values(await one('SELECT system_identifier::text FROM pg_control_system();'))[0];
    await sql('BEGIN;');
    try {
        const actual=await evidenceFromResults(await sql(commands.join('\n').replace("E'123'",literal(systemId))),false);
        assert.equal(actual.availability,'not-installed'); await sql('COMMIT;');
    } catch(e) { await sql('ROLLBACK;'); throw e; }
    assert.equal((await transaction()).availability,'installed');
    assert.ok(output.some(m=>m.includes('availability=installed')));
});
