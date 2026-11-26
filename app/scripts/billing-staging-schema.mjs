#!/usr/bin/env node
// Hand-run schema applier for the self-hosted staging/preview and the empty self-hosted
// production database (aws-production). Intentionally independent of the hosted production runner.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PRODUCTION_RECEIPT_ONLY_PINS, runProductionNativeSchema, OVERRIDE_FILE, OVERRIDE_SHA256 } from './billing-production-native.mjs';
import { runOperatorOverrides } from './billing-operator-overrides.mjs';

export const STAGING_REF = 'yjnwyugyhfpalqpqrnnt';
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const EXPLICIT_FILES = Object.freeze([
    'app/drizzle/0000_massive_mole_man.sql',
    'app/drizzle/0001_telemetry.sql',
    'app/drizzle/0002_os_access.sql',
    'app/drizzle/0003_billing.sql',
    'app/drizzle/0004_billing_v2.sql',
    'app/drizzle/0005_billing_sessions.sql',
    'app/drizzle/0006_compute_migrations.sql',
    'app/drizzle/0007_paid_session_deadlines.sql',
    'docs/aws-computers/sql/0001_compute_placement.sql.txt',
    'docs/aws-computers/sql/0002_ready_pool.sql.txt',
    // Applied out of band by rebase_release.py on staging (baseline it there); logged here for production.
    'docs/aws-computers/sql/0002_image_rebase.sql.txt',
    'docs/aws-computers/sql/0003_pool_hosts_v2.sql.txt',
    'app/drizzle/0008_pool_dispatch.sql',
    'app/drizzle/0009_capacity_demands.sql',
    'app/drizzle/0010_migration_restore_progress.sql',
    'app/drizzle/0011_feedback.sql',
    'app/drizzle/0012_compute_reverse_moves.sql',
    'app/drizzle/0019_operator_entitlements.sql',
    'app/drizzle/0020_operator_refusal_receipts.sql',
    'app/drizzle/0021_standard_trial.sql',
    'app/drizzle/0022_feedback_notifications.sql',
    'app/drizzle/0023_operator_issued_by.sql',
    // Incident alerts and AI request traces: the staging-released pair, applied for real on production after 0023.
    'app/drizzle/0024_telemetry_alerts.sql',
    'app/drizzle/0025_ai_request_traces.sql',
    // Delegation replay ledger (EZiL MCP delegated reads). Must really run on production; never baselined.
    'app/drizzle/0030_delegation_replay.sql',
]);
export const TARGETED_APPLY_FILE = 'app/drizzle/0030_delegation_replay.sql';
const TABLE = 'public.ezil_staging_schema_log';
const HASH = /^[a-f0-9]{64}$/;
class Refusal extends Error {}
const refuse = (message) => { throw new Refusal(message); };

export function validateDatabaseUrl(value, target = 'ezil-os-awstest') {
    if (!['ezil-os-awstest', 'aws-preview', 'aws-production'].includes(target)) refuse('Unknown staging target.');
    if (!value || typeof value !== 'string') refuse('BILLING_STAGING_DATABASE_URL is required.');
    let decoded = value;
    let invalidEncoding = false;
    try { decoded = decodeURIComponent(value); } catch { invalidEncoding = true; }
    // Check the entire URL, including password/path/query, before accepting the pin.
    const inspected = `${value}\n${decoded}`.toLowerCase();
    if (inspected.includes('btgqfmnzycdecmeyqubx')) refuse('LIVE production project btgqfmnzycdecmeyqubx is forbidden (including its preview alias).');
    if (inspected.includes('curomaahbwlrddzijatd')) refuse('Website project curomaahbwlrddzijatd is forbidden.');
    if (invalidEncoding) refuse('Invalid staging database URL encoding.');
    let url;
    try { url = new URL(value); } catch { refuse('Invalid staging database URL.'); }
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || url.hash || /[\u0000-\u0020\u007f]/.test(value) || decoded.includes('\0')) {
        refuse('Expected a PostgreSQL database URL without whitespace or a fragment.');
    }
    const user = decodeURIComponent(url.username);
    if (!/^[a-zA-Z0-9.-]+$/.test(url.hostname) ||
        !/^[a-zA-Z0-9_-]*$/.test(decodeURIComponent(url.pathname.replace(/^\//, '')))) {
        refuse('Expected a single DNS host and a plain database name.');
    }
    if (target === 'aws-production') {
        // Run inside the production DB container's network namespace only; the system-id pin is the guard.
        if (!(['127.0.0.1', 'localhost'].includes(url.hostname) && (url.port === '5432' || url.port === ''))) {
            refuse('aws-production requires localhost or 127.0.0.1:5432 inside the database container namespace.');
        }
    }
    if (target === 'aws-preview') {
        const tunnel = ['127.0.0.1', 'localhost'].includes(url.hostname) && url.port === '15432';
        const privateHost = url.hostname === '10.61.20.35' && url.port === '5432';
        if (!tunnel && !privateHost) refuse('aws-preview requires localhost or 127.0.0.1:15432, or 10.61.20.35:5432.');
    } else if (target === 'ezil-os-awstest' && !url.hostname.includes(STAGING_REF) && !user.includes(STAGING_REF)) {
        refuse(`Staging project pin missing: host or user must contain ${STAGING_REF}.`);
    }
    // libpq query parameters can override the pinned authority (host, user,
    // hostaddr, service, dbname). Only non-routing options are accepted.
    for (const [key, option] of url.searchParams) {
        if (key === 'sslmode' && ['disable', 'allow', 'prefer', 'require', 'verify-ca', 'verify-full'].includes(option)) continue;
        if (key === 'connect_timeout' && /^\d+$/.test(option)) continue;
        refuse('Unsupported database URL query option; only sslmode and connect_timeout are allowed.');
    }
    return url;
}

// Used on every emitted message, including controlled errors and filenames.
export function redact(message, databaseUrl) {
    let result = String(message);
    if (!databaseUrl) return result;
    const hidden = [databaseUrl];
    try {
        const password = new URL(databaseUrl).password;
        hidden.push(password, decodeURIComponent(password));
    } catch { /* Invalid URLs are never included in diagnostics. */ }
    for (const value of hidden.filter(Boolean).sort((a, b) => b.length - a.length)) {
        result = result.split(value).join('[REDACTED]');
    }
    return result;
}

export function orderFiles(drizzleNames, placementNames) {
    const present = new Set([
        ...drizzleNames.map((name) => `app/drizzle/${name}`),
        ...placementNames.map((name) => `docs/aws-computers/sql/${name}`),
    ]);
    for (const file of EXPLICIT_FILES) {
        if (!present.has(file)) refuse(`Required schema file missing: ${file}`);
    }
    const v3 = drizzleNames.filter((name) => name.includes('v3') && name.endsWith('.sql')).sort();
    if (v3.some((name) => !/^[a-zA-Z0-9_.-]+\.sql$/.test(name))) refuse('Invalid v3 schema filename.');
    return [...new Set([...EXPLICIT_FILES, ...v3.map((name) => `app/drizzle/${name}`)])];
}

export const sha256 = (content) => createHash('sha256').update(content).digest('hex');

export function buildPlan(files, logged = null, receiptOnlyPins = {}) {
    const rows = new Map();
    if (logged !== null) {
        if (!Array.isArray(logged)) refuse('Invalid staging schema log.');
        for (const row of logged) {
            if (!row || typeof row.file !== 'string' || !HASH.test(row.sha256) ||
                !['apply', 'baseline'].includes(row.mode) || rows.has(row.file)) refuse('Invalid staging schema log row.');
            const pinnedReceipt = Object.hasOwn(receiptOnlyPins, row.file);
            if (pinnedReceipt ? row.sha256 !== receiptOnlyPins[row.file] || row.mode !== 'apply'
                : !files.some(({ file }) => file === row.file)) {
                refuse('Staging schema log contains a file outside the reviewed list.');
            }
            rows.set(row.file, row);
        }
    }
    return files.map(({ file, sha256: digest }) => {
        const row = rows.get(file);
        if (row && row.sha256 !== digest) refuse(`SHA-256 mismatch: ${file}`);
        return { file, sha256: digest, status: logged === null ? null : row ? `applied (${row.mode})` : 'pending' };
    });
}

export function renderPlan(files, logged = null, receiptOnlyPins = {}) {
    return buildPlan(files, logged, receiptOnlyPins).map(({ file, sha256: digest, status }) =>
        `${file}  ${digest}${status === null ? '' : `  ${status}`}`).join('\n');
}

export function parseArgs(args) {
    let yes = false, target = 'ezil-os-awstest', expectSystemId, only;
    let operatorOverrides = false;
    let nativeProduction = false, hardenReceiptAcl = false, expectRole, expectDatabase, expectEventTriggerSha256, expectReceiptAclSha256;
    const positional = [], seen = new Set();
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg === '--yes') { yes = true; continue; }
        if (arg === '--operator-access-overrides') {
            if (operatorOverrides) refuse('Duplicate --operator-access-overrides.');
            operatorOverrides = true;
            continue;
        }
        if (arg === '--native-production') {
            if (nativeProduction) refuse('Duplicate --native-production.');
            nativeProduction = true;
            continue;
        }
        if (arg === '--harden-receipt-acl') {
            if (hardenReceiptAcl) refuse('Duplicate --harden-receipt-acl.');
            hardenReceiptAcl = true;
            continue;
        }
        if (['--target', '--expect-system-id', '--only', '--expect-role', '--expect-database', '--expect-event-trigger-sha256', '--expect-receipt-acl-sha256'].includes(arg)) {
            if (seen.has(arg) || !args[i + 1] || args[i + 1].startsWith('--')) refuse(`Missing or duplicate ${arg}.`);
            seen.add(arg);
            const value = args[++i];
            if (arg === '--target') target = value;
            else if (arg === '--only') only = value;
            else if (arg === '--expect-system-id') expectSystemId = value;
            else if (arg === '--expect-role') expectRole = value;
            else if (arg === '--expect-database') expectDatabase = value;
            else if (arg === '--expect-event-trigger-sha256') expectEventTriggerSha256 = value;
            else expectReceiptAclSha256 = value;
        } else if (arg.startsWith('--')) refuse('Unknown staging option.');
        else positional.push(arg);
    }
    if (!['ezil-os-awstest', 'aws-preview', 'aws-production'].includes(target)) refuse('Unknown staging target.');
    if (target.startsWith('aws-') && !/^[0-9]+$/.test(expectSystemId ?? '')) refuse(`${target} requires --expect-system-id <digits>.`);
    if (!target.startsWith('aws-') && expectSystemId !== undefined) refuse('--expect-system-id requires an aws-* target.');
    const mode = positional.shift() ?? 'plan';
    if (!['plan', 'apply', 'baseline', 'rollback-preflight'].includes(mode)) refuse('Unknown schema operation; use plan, apply, baseline, or rollback-preflight with --operator-access-overrides.');
    if (['apply', 'baseline'].includes(mode) && !yes) refuse(`${mode} requires --yes.`);
    if (mode === 'baseline' ? positional.length === 0 : positional.length !== 0) refuse('Only baseline accepts file arguments; baseline needs at least one file.');
    if (operatorOverrides) {
        if (!target.startsWith('aws-') || nativeProduction || hardenReceiptAcl || expectReceiptAclSha256 !== undefined || only !== undefined || mode === 'baseline') {
            refuse('0038 requires its exclusive --operator-access-overrides mode on an aws-* target; never baseline.');
        }
        if (!['postgres', 'supabase_admin'].includes(expectRole) || !/^[a-zA-Z0-9_]{1,63}$/.test(expectDatabase ?? '')) {
            refuse('0038 requires explicit --expect-role postgres|supabase_admin and --expect-database.');
        }
        if (mode === 'apply' ? !HASH.test(expectEventTriggerSha256 ?? '') : expectEventTriggerSha256 !== undefined) {
            refuse('Only 0038 apply requires --expect-event-trigger-sha256 from reviewed preflight.');
        }
        return { mode, files: [], yes, target, expectSystemId, operatorOverrides, expectRole, expectDatabase, expectEventTriggerSha256 };
    }
    if (mode === 'rollback-preflight') refuse('rollback-preflight requires --operator-access-overrides.');
    // Targeted apply: exactly one named file (a second --only is refused above); the default apply still runs every pending file.
    if (only !== undefined && mode !== 'apply') refuse('--only is accepted only by apply.');
    // Only the delegation replay ledger is targetable, by its exact canonical path (no basename or ./ alias).
    if (only !== undefined && only !== TARGETED_APPLY_FILE) refuse(`--only accepts only ${TARGETED_APPLY_FILE}.`);
    if (nativeProduction) {
        if (target !== 'aws-production' || mode === 'baseline' || only !== undefined) {
            refuse('--native-production requires plan or apply on aws-production without --only.');
        }
        if (!['postgres', 'supabase_admin'].includes(expectRole) || !/^[a-zA-Z0-9_]{1,63}$/.test(expectDatabase ?? '')) {
            refuse('--native-production requires explicit --expect-role postgres|supabase_admin and --expect-database.');
        }
        if (mode === 'apply' && !HASH.test(expectEventTriggerSha256 ?? '')) {
            refuse('Native production apply requires --expect-event-trigger-sha256 from the reviewed preflight.');
        }
        if (mode === 'plan' && expectEventTriggerSha256 !== undefined) {
            refuse('The event trigger pin is accepted only by native production apply.');
        }
        if (hardenReceiptAcl && mode === 'apply' && !HASH.test(expectReceiptAclSha256 ?? '')) {
            refuse('Receipt ACL hardening requires --expect-receipt-acl-sha256 from the reviewed preflight.');
        }
        if (expectReceiptAclSha256 !== undefined && (!hardenReceiptAcl || mode !== 'apply')) {
            refuse('The receipt ACL pin is accepted only by native production ACL hardening apply.');
        }
        return { mode, files: positional, yes, target, expectSystemId, only, nativeProduction, expectRole, expectDatabase,
            expectEventTriggerSha256, hardenReceiptAcl, expectReceiptAclSha256 };
    }
    if (hardenReceiptAcl || [expectRole, expectDatabase, expectEventTriggerSha256, expectReceiptAclSha256].some(value => value !== undefined)) {
        refuse('Native production database and catalog pins require --native-production.');
    }
    return { mode, files: positional, yes, target, expectSystemId, only };
}

const literal = (value) => `E'${value.replaceAll('\\', '\\\\').replaceAll("'", "''")}'`;
const insertSQL = (entry, mode) => `INSERT INTO ${TABLE} (file, sha256, mode) VALUES (${literal(entry.file)}, ${literal(entry.sha256)}, ${literal(mode)});`;

export function run(args = process.argv.slice(2), {
    env = process.env,
    spawnSyncImpl = spawnSync,
    write = (message) => console.log(message),
} = {}) {
    const databaseUrl = env.BILLING_STAGING_DATABASE_URL;
    const emit = (message) => write(redact(message, databaseUrl));
    try {
        const { mode, files: baselineFiles, target, expectSystemId, only, nativeProduction, expectRole, expectDatabase, expectEventTriggerSha256,
            hardenReceiptAcl, expectReceiptAclSha256, operatorOverrides } = parseArgs(args);
        const receiptOnlyPins = target === 'aws-production' ? PRODUCTION_RECEIPT_ONLY_PINS : { [OVERRIDE_FILE]: OVERRIDE_SHA256 };
        // The files this run may write: baseline's arguments or apply's single --only file; undefined for a full apply.
        const requested = only === undefined ? baselineFiles : [only];
        const connection = databaseUrl ? validateDatabaseUrl(databaseUrl, target) : null;
        if (!connection && (mode !== 'plan' || target.startsWith('aws-'))) refuse('BILLING_STAGING_DATABASE_URL is required.');
        const ordered = orderFiles(readdirSync(resolve(ROOT, 'app/drizzle')), readdirSync(resolve(ROOT, 'docs/aws-computers/sql')));
        // Production applies the reviewed list that belongs there (release plan §4.1-4.2) under the same guards as
        // preview: localhost:5432 host pin, pg_control system-id pin, SHA-256 re-check, one logged transaction per
        // file. 0003-0011 are already applied there; 0019-0023 apply with their releases, 0024-0025 (incident alerts,
        // AI request traces) and 0030 (delegation replay ledger) with this one. None of them may be baselined (recorded
        // as already present) on production — they must really run.
        if (target === 'aws-production' && mode === 'baseline' &&
            requested.some(name => ['0003_pool_hosts_v2.sql.txt', '0008_pool_dispatch.sql', '0009_capacity_demands.sql', '0010_migration_restore_progress.sql', '0011_feedback.sql', '0019_operator_entitlements.sql', '0020_operator_refusal_receipts.sql', '0021_standard_trial.sql', '0022_feedback_notifications.sql', '0023_operator_issued_by.sql', '0024_telemetry_alerts.sql', '0025_ai_request_traces.sql', '0030_delegation_replay.sql'].includes(basename(name)))) {
            refuse('Pool hosts v2, pool dispatch, capacity demand, migration restore progress, feedback, operator entitlements, operator refusal receipts, the Standard trial, feedback notifications, the issuing organization, incident alerts, AI request traces and the delegation replay ledger must be applied on production, never baselined.');
        }
        // 0012 (reverse moves) changes no pre-existing table and the app probes for it ("production today"): it stays
        // staging-only, never applied or baselined on production (it is skipped in the apply loop below, and any
        // explicit baseline/apply naming it is refused here).
        if (target === 'aws-production' &&
            requested.some(name => basename(name) === '0012_compute_reverse_moves.sql')) {
            refuse('Reverse moves (0012) are staging-only; production apply/baseline is forbidden.');
        }
        const files = ordered.map((file) => ({ file, sha256: sha256(readFileSync(resolve(ROOT, file))) }));
        const selected = new Set(requested.map((name) => {
            const normalized = name.replace(/^\.\//, '');
            const matches = ordered.filter((file) => file === normalized || basename(file) === normalized);
            if (matches.length !== 1) refuse('Baseline file must uniquely name a file in the plan.');
            return matches[0];
        }));
        if (!databaseUrl) {
            emit(renderPlan(files));
            return 0;
        }

        // No URL/password in argv, no psql startup file, password prompts or
        // inherited libpq routing overrides. Never forward child diagnostics.
        const childEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith('PG') && key !== 'BILLING_STAGING_DATABASE_URL'));
        // Pass individual libpq fields: PGDATABASE is a database NAME, not a
        // reliable URI expansion mechanism. No inherited host can take effect.
        Object.assign(childEnv, {
            PGHOST: connection.hostname,
            PGPORT: connection.port || '5432',
            PGUSER: decodeURIComponent(connection.username) || 'postgres',
            PGPASSWORD: decodeURIComponent(connection.password),
            PGDATABASE: decodeURIComponent(connection.pathname.replace(/^\//, '')) || 'postgres',
            PGSSLMODE: connection.searchParams.get('sslmode') || (target.startsWith('aws-') ? 'disable' : 'require'),
            PGCONNECT_TIMEOUT: connection.searchParams.get('connect_timeout') || '15',
            PGPASSFILE: '/dev/null',
        });
        const psql = (parameters, { readOnly = false, repeatableRead = false } = {}) => {
            let result;
            try {
                result = spawnSyncImpl('psql', ['-X', '--no-password', '-v', 'ON_ERROR_STOP=1', '-q', '-A', '-t', ...(readOnly ? ['-c', repeatableRead ? 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY;' : 'SET TRANSACTION READ ONLY;'] : []), ...(target.startsWith('aws-') && !parameters.includes('SELECT system_identifier FROM pg_control_system();') ?
                        ['-c', `DO $pin$ BEGIN IF (SELECT system_identifier::text FROM pg_control_system()) IS DISTINCT FROM ${literal(expectSystemId)} THEN RAISE EXCEPTION 'System identifier mismatch'; END IF; END; $pin$;`] : []), ...parameters], {
                    cwd: ROOT, env: childEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
                });
            } catch { refuse('psql could not start; diagnostics suppressed to protect credentials.'); }
            if (result.error || result.signal || result.status !== 0) refuse('psql failed; stopped without retry. Outcome may be unconfirmed; run plan before retrying. Diagnostics suppressed to protect credentials.');
            return result.stdout;
        };
        if (operatorOverrides) {
            return runOperatorOverrides({ mode, target, expectRole, expectDatabase, expectEventTriggerSha256, legacyFiles: files, psql, emit });
        }
        if (nativeProduction) {
            const legacyFiles = files.filter(({ file }) => EXPLICIT_FILES.includes(file) && basename(file) !== '0012_compute_reverse_moves.sql');
            return runProductionNativeSchema({ mode, expectRole, expectDatabase, expectEventTriggerSha256, hardenReceiptAcl,
                expectReceiptAclSha256, legacyFiles, psql, emit });
        }
        // Verify before even creating the log. Each later psql call opens a new
        // connection, so repeat the pin inside that same session before its SQL.
        if (target.startsWith('aws-')) {
            const actual = psql(['-c', 'SELECT system_identifier FROM pg_control_system();']).trim();
            if (!/^[0-9]+$/.test(actual) || actual !== expectSystemId) refuse('System identifier mismatch; no schema operation performed.');
        }
        psql(['--single-transaction', '-c', `CREATE TABLE IF NOT EXISTS ${TABLE} (file text primary key, sha256 text not null, applied_at timestamptz not null default now(), mode text not null);`]);
        let logged;
        try {
            logged = JSON.parse(psql(['-c', `SELECT COALESCE(json_agg(row_to_json(entry)), '[]'::json)::text FROM (SELECT file, sha256, mode FROM ${TABLE} ORDER BY file) entry;`]));
        } catch (error) {
            if (error instanceof Refusal) throw error;
            refuse('Could not read the staging schema log; database output suppressed.');
        }
        // Validate the whole log before printing a plan or changing any schema file.
        if (!Array.isArray(logged)) refuse('Invalid staging schema log.');
        const plan = buildPlan(files, logged, receiptOnlyPins);
        if (mode === 'plan') {
            emit(renderPlan(files, logged, receiptOnlyPins));
            return 0;
        }
        for (const entry of plan) {
            if ((mode === 'baseline' || only !== undefined) && !selected.has(entry.file)) continue;
            // 0012 (reverse moves) is staging-only on production: never applied or logged there (the app probes for it).
            if (target === 'aws-production' && basename(entry.file) === '0012_compute_reverse_moves.sql') {
                emit(`${entry.file}: staging-only on production; skipped`);
                continue;
            }
            if (entry.status !== 'pending') {
                emit(`${entry.file}: already logged; skipped`);
                continue;
            }
            if (sha256(readFileSync(resolve(ROOT, entry.file))) !== entry.sha256) refuse(`SHA-256 mismatch: ${entry.file}`);
            // -f and the following -c execute in the SAME transaction: a failed
            // migration or log insert cannot leave an unlogged committed schema.
            const parameters = ['--single-transaction'];
            if (mode === 'apply') parameters.push('-f', resolve(ROOT, entry.file));
            parameters.push('-c', insertSQL(entry, mode));
            emit(`${entry.file}: ${mode === 'apply' ? 'applying' : 'baselining'}`);
            psql(parameters);
            emit(`${entry.file}: ${mode === 'apply' ? 'applied' : 'baselined'}`);
        }
        return 0;
    } catch (error) {
        if (args.includes('--operator-access-overrides')) emit('0038 availability=unknown; HOLD. No count or rollback authorization.');
        emit(error instanceof Refusal ? error.message : 'Staging schema operation failed; diagnostics suppressed to protect credentials.');
        return 1;
    }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    process.exitCode = run();
}
