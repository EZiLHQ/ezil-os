// Narrow extension of the existing versioned psql runner. No connection, credential,
// deployment, baseline, reconciliation, or SQL-file selection API lives here.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { eventTriggerDigest, logShape, verifyReceiptAcl, NATIVE_PRODUCTION_FILES,
    PRODUCTION_RECEIPT_ONLY_PINS, OVERRIDE_FILE, OVERRIDE_SHA256 } from './billing-production-native.mjs';
import { catalogSQL, ENTITLEMENTS, EVENTS, EXPECTED, literal } from './billing-operator-overrides-catalog.mjs';

const ROOT = new URL('../../', import.meta.url);
const LOG = 'public.ezil_staging_schema_log';
const HASH = /^[a-f0-9]{64}$/;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const guard = (body, label = 'override_guard') => `DO $${label}$ BEGIN ${body} END $${label}$;`;
const reject = (expr, message) => `IF (${expr}) THEN RAISE EXCEPTION ${literal(message)}; END IF;`;
const prerequisites = Object.freeze({
    'app/drizzle/0019_operator_entitlements.sql': 'ffe4ec335eabc8213664e5a71e1fcd4f6edf36cefbcdc69d7a569b5198375fc4',
    'app/drizzle/0020_operator_refusal_receipts.sql': 'c2b3dedaf9a53d5e449a59ebe1d8a3f0f9b863ed7d2c81c79d3d9bd1ce6b7951',
    'app/drizzle/0023_operator_issued_by.sql': '7bae267c2e9a281c60d9e1e96cf8a64788e43dbfd51c65e44214182b6ead5c92',
});
const hasReceipt = `EXISTS (SELECT 1 FROM ${LOG} WHERE file=${literal(OVERRIDE_FILE)})`;

export function loadOverrideSource() {
    const bytes = readFileSync(new URL(OVERRIDE_FILE, ROOT));
    const sql = bytes.toString('utf8');
    if (digest(bytes) !== OVERRIDE_SHA256 || !Buffer.from(sql).equals(bytes)) throw new Error('0038 source mismatch');
    return sql;
}

function historyGuard(legacyFiles, target) {
    // Existing manifest remains snapshot-only. Its reviewed sources can be recognized
    // as receipts; this never selects their SQL for execution. Missing 0034 remains
    // a refusal until the integrator repairs the manifest through review.
    const manifest = JSON.parse(readFileSync(new URL('.github/production-migrations.json', ROOT), 'utf8'));
    const reviewed = new Map(legacyFiles.map(entry => [entry.file, entry.sha256]));
    const applyOnly = new Set([...Object.keys(PRODUCTION_RECEIPT_ONLY_PINS), ...Object.keys(prerequisites),
        'app/drizzle/0030_delegation_replay.sql']);
    for (const source of manifest.sources) {
        if (source.kind !== 'snapshot' || !/^app\/drizzle\/\d{4}_[a-z0-9_]+\.sql$/.test(source.path) || !HASH.test(source.sha256)) {
            throw new Error('Unsupported reviewed receipt source');
        }
        if (digest(readFileSync(new URL(source.path, ROOT))) !== source.sha256) throw new Error('Receipt source mismatch');
        if (!reviewed.has(source.path)) applyOnly.add(source.path);
        if (reviewed.has(source.path) && reviewed.get(source.path) !== source.sha256) throw new Error('Conflicting receipt source');
        reviewed.set(source.path, source.sha256);
    }
    for (const [file, hash] of Object.entries({ ...PRODUCTION_RECEIPT_ONLY_PINS, ...prerequisites })) {
        if (reviewed.get(file) !== hash) throw new Error('Pinned receipt source mismatch');
    }
    if (target === 'aws-production') reviewed.delete('app/drizzle/0012_compute_reverse_moves.sql');
    const values = [...reviewed].map(([file, hash]) => `(${literal(file)},${literal(hash)})`).join(',');
    const nativeNames = NATIVE_PRODUCTION_FILES.map(literal).join(',');
    return guard(
        reject(`EXISTS (SELECT 1 FROM ${LOG} l LEFT JOIN (VALUES ${values}) e(file,sha256) ON e.file=l.file
            WHERE e.file IS NULL OR l.sha256<>e.sha256 OR l.mode NOT IN ('apply','baseline'))`, 'Unreviewed receipt history') +
        reject(`EXISTS (SELECT 1 FROM ${LOG} WHERE file IN (${[...applyOnly].map(literal).join(',')}) AND mode<>'apply')`, 'Exact apply receipts required') +
        Object.keys(prerequisites).map(file => reject(`NOT EXISTS (SELECT 1 FROM ${LOG} WHERE file=${literal(file)} AND mode='apply')`,
            'Missing operator prerequisite receipt')).join('\n') +
        reject(`(SELECT count(*) FROM ${LOG} WHERE file IN (${nativeNames})) NOT IN (0,${NATIVE_PRODUCTION_FILES.length})`, 'Partial native receipt history'));
}

const clientAccess = table => ['anon', 'authenticated'].map(role =>
    `has_table_privilege(${literal(role)},${literal(table)},'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') OR
     has_any_column_privilege(${literal(role)},${literal(table)},'SELECT,INSERT,UPDATE,REFERENCES')`).join(' OR ');

function relationGuard(table, rls) {
    return reject(`NOT EXISTS (SELECT 1 FROM pg_class WHERE oid=to_regclass(${literal(table)}) AND relkind='r'
        AND relpersistence='p' AND relowner=current_user::regrole AND relrowsecurity=${rls} AND NOT relforcerowsecurity
        AND NOT relispartition AND NOT relhassubclass)`, 'Operator relation ownership/RLS mismatch') +
        reject(`EXISTS (SELECT 1 FROM pg_inherits WHERE inhrelid=${literal(table)}::regclass OR inhparent=${literal(table)}::regclass)
          OR EXISTS (SELECT 1 FROM pg_policy WHERE polrelid=${literal(table)}::regclass)
          OR EXISTS (SELECT 1 FROM pg_rewrite WHERE ev_class=${literal(table)}::regclass)
          OR EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid=${literal(table)}::regclass AND attisdropped)`, 'Unsupported operator relation shape');
}

function schemaGuard() {
    // Full checks/indexes/columns make the migration's IF NOT EXISTS and legacy
    // sku-column CHECK loop safe: no unrelated constraint can enter that loop.
    const shape = value => literal(JSON.stringify(value)) + '::jsonb';
    const functionName = 'public.ezil_operator_entitlement_events_append_only()';
    const source = "\nBEGIN\n    RAISE EXCEPTION 'ezil_operator_entitlement_events is append-only';\nEND;\n";
    return guard(
        relationGuard(ENTITLEMENTS, true) + relationGuard(EVENTS, true) + relationGuard(LOG, false) +
        reject(`(SELECT count(*) FROM pg_constraint WHERE conrelid='${LOG}'::regclass)<>1
            OR (SELECT count(*) FROM pg_index WHERE indrelid='${LOG}'::regclass)<>1
            OR EXISTS (SELECT 1 FROM pg_attribute a JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
                WHERE a.attrelid='${LOG}'::regclass AND a.attname<>'applied_at')`, 'Unsupported receipt constraints/indexes/defaults') +
        reject(`${clientAccess(ENTITLEMENTS)} OR ${clientAccess(EVENTS)}`, 'Operator client privileges present') +
        reject(`(${catalogSQL(EVENTS)}) IS DISTINCT FROM ${shape(EXPECTED.events)}`, 'Operator audit schema mismatch') +
        reject(`(${catalogSQL(ENTITLEMENTS)}) IS DISTINCT FROM CASE WHEN ${hasReceipt}
            THEN ${shape(EXPECTED.installed)} ELSE ${shape(EXPECTED.old)} END`, '0038 schema/receipt mismatch') +
        reject(`CASE WHEN ${hasReceipt} THEN to_regclass('public.ezil_operator_entitlements_one_live') IS NOT NULL
            ELSE to_regclass('public.ezil_operator_entitlements_one_live_grant') IS NOT NULL
              OR to_regclass('public.ezil_operator_entitlements_one_live_override') IS NOT NULL END`, '0038 index name collision') +
        reject(`NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_language l ON l.oid=p.prolang
            WHERE p.oid=to_regprocedure(${literal(functionName)}) AND p.proowner=current_user::regrole
            AND p.prosrc=${literal(source)} AND l.lanname='plpgsql' AND p.prorettype='trigger'::regtype
            AND p.prokind='f' AND p.provolatile='v' AND NOT p.prosecdef AND NOT p.proleakproof AND p.proconfig IS NULL)
            OR has_function_privilege('anon',${literal(functionName)},'EXECUTE')
            OR has_function_privilege('authenticated',${literal(functionName)},'EXECUTE')`, 'Untrusted append-only audit function'));
}

function settings(expectRole, expectDatabase, readOnly) {
    if (!['postgres', 'supabase_admin'].includes(expectRole) || !/^[a-zA-Z0-9_]{1,63}$/.test(expectDatabase ?? '')) throw new Error('Invalid identity pins');
    return `SET LOCAL search_path=pg_catalog,public;
SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='60s';
SET LOCAL row_security=off; SET LOCAL standard_conforming_strings=on; SET LOCAL client_min_messages=error;
` + guard(
        reject(`current_user IS DISTINCT FROM ${literal(expectRole)} OR session_user IS DISTINCT FROM ${literal(expectRole)}
            OR current_database() IS DISTINCT FROM ${literal(expectDatabase)}
            OR NOT has_schema_privilege(current_user,'public','USAGE,CREATE')
            OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon')
            OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated')`, '0038 role/database/schema mismatch') +
        reject(`current_setting('transaction_read_only') <> ${literal(readOnly ? 'on' : 'off')}
            OR current_setting('transaction_isolation') <> ${literal(readOnly ? 'repeatable read' : 'read committed')}
            OR current_setting('search_path') <> 'pg_catalog, public' OR current_setting('lock_timeout') <> '5s'
            OR current_setting('statement_timeout') <> '1min' OR current_setting('row_security') <> 'off'
            OR current_setting('standard_conforming_strings') <> 'on' OR current_setting('client_min_messages') <> 'error'`, '0038 transaction settings mismatch'));
}

export const COUNT_KEYS = Object.freeze(['overrides_stored', 'overrides_set', 'overrides_active_free', 'overrides_active_paid',
    'overrides_expired', 'overrides_future', 'overrides_ended', 'overrides_until_revoked', 'overrides_active_until_revoked',
    'ordinary_stored', 'ordinary_set', 'ordinary_active', 'ordinary_expired', 'ordinary_future', 'ordinary_ended',
    'ordinary_until_revoked', 'coexisting_set_slots', 'coexisting_active_slots']);
function evidenceSQL() {
    const conditions = [
        'ov', 'ov AND unended', "ov AND active AND sku='free_v3'", "ov AND active AND sku IN ('standard_monthly_v3','premium_monthly_v3')",
        'ov AND unended AND ends_at<=now()', 'ov AND unended AND starts_at>now()', 'ov AND NOT unended',
        'ov AND unended AND ends_at IS NULL', 'ov AND active AND ends_at IS NULL',
        'NOT ov', 'NOT ov AND unended', 'NOT ov AND active', 'NOT ov AND unended AND ends_at<=now()',
        'NOT ov AND unended AND starts_at>now()', 'NOT ov AND NOT unended', 'NOT ov AND unended AND ends_at IS NULL',
    ];
    const counts = COUNT_KEYS.slice(0, conditions.length).map((key, i) =>
        `${literal(key)},count(*) FILTER (WHERE ${conditions[i]})::text`);
    counts.push("'coexisting_set_slots',(SELECT count(*)::text FROM (SELECT user_id FROM rows WHERE unended GROUP BY user_id HAVING bool_or(ov) AND bool_or(NOT ov)) s)");
    counts.push("'coexisting_active_slots',(SELECT count(*)::text FROM (SELECT user_id FROM rows WHERE active GROUP BY user_id HAVING bool_or(ov) AND bool_or(NOT ov)) s)");
    return `WITH rows AS (SELECT user_id,sku,starts_at,ends_at,ended_at IS NULL AS unended,
        COALESCE((to_jsonb(e)->>'access_override')::boolean,false) AS ov,
        ended_at IS NULL AND starts_at<=now() AND (ends_at IS NULL OR ends_at>now()) AS active FROM ${ENTITLEMENTS} e)
SELECT jsonb_build_object('version',1,'availability',CASE WHEN ${hasReceipt} THEN 'installed' ELSE 'not-installed' END,
    'event_trigger_sha256',(${eventTriggerDigest}),
    'attestation',jsonb_build_object('role_match',true,'session_role_match',true,'database_match',true,
        'read_only',current_setting('transaction_read_only'),'isolation',current_setting('transaction_isolation'),
        'search_path',current_setting('search_path'),'lock_timeout',current_setting('lock_timeout'),
        'statement_timeout',current_setting('statement_timeout'),'row_security',current_setting('row_security'),
        'standard_conforming_strings',current_setting('standard_conforming_strings'),'client_min_messages',current_setting('client_min_messages')),
    'counts',jsonb_build_object(${counts.join(',')}))::text FROM rows;`;
}

function rowsHash(table, expression = 'to_jsonb(t)', filter = '') {
    // Only compared inside the DDL transaction; never returned or logged. Normalizes
    // the sole allowed row change: the new false default on pre-existing assignments.
    return `SELECT encode(sha256(convert_to(COALESCE(jsonb_agg(v ORDER BY v::text)::text,'[]'),'UTF8')),'hex')
        FROM (SELECT ${expression} AS v FROM ${table} t ${filter}) r`;
}

export function buildOverrideTransaction({ mode, target, expectRole, expectDatabase, expectEventTriggerSha256, legacyFiles }) {
    if (!['plan', 'apply', 'rollback-preflight'].includes(mode) || !['aws-preview', 'aws-production'].includes(target)) throw new Error('Invalid 0038 operation');
    const source = loadOverrideSource();
    const readOnly = mode !== 'apply';
    if (!readOnly && !HASH.test(expectEventTriggerSha256 ?? '')) throw new Error('Event trigger pin required');
    const history = historyGuard(legacyFiles, target);
    const schema = schemaGuard();
    const verify = logShape + verifyReceiptAcl + history + schema;
    const locked = readOnly
        ? `LOCK TABLE ${LOG},${ENTITLEMENTS},${EVENTS} IN ACCESS SHARE MODE;`
        : `DO $override_lock$ BEGIN PERFORM pg_advisory_xact_lock(1851880553,20261117); END $override_lock$;
           LOCK TABLE ${LOG} IN SHARE ROW EXCLUSIVE MODE;
           LOCK TABLE ${ENTITLEMENTS} IN ACCESS EXCLUSIVE MODE; LOCK TABLE ${EVENTS} IN SHARE MODE;`;
    const prefix = settings(expectRole, expectDatabase, readOnly) + locked + verify;
    if (readOnly) return { sql: prefix + evidenceSQL(), readOnly, repeatableRead: true };
    const triggerGuard = guard(reject(`(${eventTriggerDigest}) IS DISTINCT FROM ${literal(expectEventTriggerSha256)}`, 'Event trigger fingerprint mismatch'));
    const assignments = rowsHash(ENTITLEMENTS, "CASE WHEN COALESCE((to_jsonb(t)->>'access_override')::boolean,false) THEN to_jsonb(t) ELSE to_jsonb(t)-'access_override' END");
    const audit = rowsHash(EVENTS);
    const receipts = rowsHash(LOG, 'to_jsonb(t)', `WHERE file<>${literal(OVERRIDE_FILE)}`);
    const apply = `DO $override_apply$ DECLARE before_assignments text; before_audit text; before_receipts text; BEGIN
        before_assignments := (${assignments}); before_audit := (${audit}); before_receipts := (${receipts});
        IF NOT ${hasReceipt} THEN
            EXECUTE ${literal(source)};
            INSERT INTO ${LOG} (file,sha256,mode) VALUES (${literal(OVERRIDE_FILE)},${literal(OVERRIDE_SHA256)},'apply');
        END IF;
        ${reject(`(${assignments}) IS DISTINCT FROM before_assignments OR (${audit}) IS DISTINCT FROM before_audit
            OR (${receipts}) IS DISTINCT FROM before_receipts`, '0038 changed existing data or receipts')}
        END $override_apply$;`;
    // Counts are recomputed under the DDL locks in this transaction. They never
    // authorize a downgrade; installed schema and exact history must still agree.
    return { sql: prefix + triggerGuard + evidenceSQL() + apply + verify + triggerGuard, readOnly, repeatableRead: false };
}

export function parseOverrideEvidence(output, readOnly) {
    let value;
    try { value = JSON.parse(output); } catch { throw new Error('Unavailable count evidence'); }
    const exactKeys = (object, keys) => object && typeof object === 'object' && !Array.isArray(object) &&
        Object.keys(object).sort().join(',') === [...keys].sort().join(',');
    const attestation = { role_match: true, session_role_match: true, database_match: true,
        read_only: readOnly ? 'on' : 'off', isolation: readOnly ? 'repeatable read' : 'read committed',
        search_path: 'pg_catalog, public', lock_timeout: '5s', statement_timeout: '1min', row_security: 'off',
        standard_conforming_strings: 'on', client_min_messages: 'error' };
    if (!exactKeys(value, ['version','availability','event_trigger_sha256','attestation','counts']) || value.version !== 1 ||
        !['installed','not-installed'].includes(value.availability) || !HASH.test(value.event_trigger_sha256 ?? '') ||
        !exactKeys(value.attestation, Object.keys(attestation)) || Object.entries(attestation).some(([key, expected]) => value.attestation[key] !== expected) ||
        !exactKeys(value.counts, COUNT_KEYS) || COUNT_KEYS.some(key => typeof value.counts[key] !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value.counts[key]))) {
        throw new Error('Unavailable count evidence');
    }
    const c = Object.fromEntries(COUNT_KEYS.map(key => [key, BigInt(value.counts[key])]));
    if (c.overrides_stored !== c.overrides_set+c.overrides_ended || c.ordinary_stored !== c.ordinary_set+c.ordinary_ended ||
        c.overrides_set !== c.overrides_active_free+c.overrides_active_paid+c.overrides_expired+c.overrides_future ||
        c.ordinary_set !== c.ordinary_active+c.ordinary_expired+c.ordinary_future ||
        c.overrides_until_revoked > c.overrides_set || c.overrides_active_until_revoked > c.overrides_until_revoked ||
        c.overrides_active_until_revoked > c.overrides_active_free+c.overrides_active_paid || c.ordinary_until_revoked > c.ordinary_set ||
        c.coexisting_set_slots > c.overrides_set || c.coexisting_set_slots > c.ordinary_set ||
        c.coexisting_active_slots > c.coexisting_set_slots || c.coexisting_active_slots > c.ordinary_active ||
        c.coexisting_active_slots > c.overrides_active_free+c.overrides_active_paid ||
        (value.availability === 'not-installed' && c.overrides_stored !== 0n)) throw new Error('Inconsistent count evidence');
    return value;
}

export function runOperatorOverrides(options) {
    const { mode, psql, emit } = options;
    try {
        const transaction = buildOverrideTransaction(options);
        const output = psql(['--single-transaction', '-c', transaction.sql], transaction);
        const evidence = parseOverrideEvidence(output, transaction.readOnly);
        emit(`0038 availability=${mode === 'apply' ? 'installed' : evidence.availability}; observation=${mode === 'apply' ? 'inside-apply-before-DDL' : 'read-only'}; exact schema and receipt verified`);
        emit('0038 enabled event trigger SHA-256 ' + evidence.event_trigger_sha256);
        emit('0038 transaction ' + Object.entries(evidence.attestation).map(([key, value]) => `${key}=${value}`).join(' '));
        emit('0038 counts ' + COUNT_KEYS.map(key => `${key}=${evidence.counts[key]}`).join(' '));
        emit('Rollback HOLD: a proved compatible-reader target is required regardless of counts; retain schema, assignments and audit history.');
        return mode === 'rollback-preflight' ? 2 : 0;
    } catch {
        emit('0038 availability=unknown; HOLD. No count or rollback authorization. Diagnostics suppressed. Apply outcome may be unconfirmed; run the read-only 0038 plan before retrying.');
        return 1;
    }
}
