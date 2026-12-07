// Read-only staging check for the presend fixture, run inside the OS web container by ssm-params.py (which prepends
// `const ARGS = {...}` after validating it). One read-only transaction with a statement timeout; prints JSON metadata
// only: counts, timestamps, codes and booleans, never a user id or hash, prompt, key or mail content. Writes nothing.
'use strict';
const postgres = require('postgres');
const SITE = 'ezil-os:apps/code#aiRequest', CODE = 'ai_presend_failed';
const env = process.env;
const mailKeySet = !!(env.FEEDBACK_SMTP2GO_API_KEY || '').trim();
let bundleHasPresend = null;
try { bundleHasPresend = require('fs').readFileSync('public/os/bundle.min.js', 'utf8').includes(CODE); } catch { /* not at this path */ }
const db = postgres(env.SUPABASE_DATABASE_URL, { max: 1, connect_timeout: 5 });

async function main () {
    const result = await db.begin('read only', async sql => {
        await sql`set local statement_timeout = '10s'`;
        const [health] = await sql`select last_scan_at, last_event_at, last_accepted_at, consecutive_failures from public.ezil_telemetry_alert_health where id = 1`;
        const [queue] = await sql`select count(*) filter (where accepted_at is null)::int as pending,
            count(*) filter (where accepted_at > now() - interval '1 hour')::int as accepted_last_hour from public.ezil_telemetry_alerts`;
        if (ARGS.mode === 'preflight') {
            const [cooldown] = await sql`select count(*)::int as n, max(created_at) as latest from public.ezil_telemetry_alerts
                where code = ${CODE} and created_at > now() - interval '6 hours'`;
            const [recent] = await sql`select count(*)::int as n from public.ezil_error_events
                where site = ${SITE} and code = ${CODE} and received_at > now() - interval '30 minutes'`;
            const blockers = [];
            if (mailKeySet) blockers.push('mail_key_present: delivery would start; abort (owner: no delivery)');
            if (bundleHasPresend === false) blockers.push('served_bundle_lacks_ai_presend_failed');
            if (cooldown.n) blockers.push('ai_presend_failed_alert_inside_6h_cooldown');
            if (recent.n) blockers.push('ai_presend_failed_events_inside_scan_window');
            if (!health?.last_scan_at || Date.now() - new Date(health.last_scan_at).getTime() > 5 * 60_000) blockers.push('scanner_not_seen_in_5_minutes');
            if (queue.pending >= 50) blockers.push('alert_queue_full');
            return { mode: 'preflight', ok: blockers.length === 0, blockers, mailKeySet, bundleHasPresend, health, queue,
                cooldown: { rows: cooldown.n, latest: cooldown.latest }, eventsInScanWindow: recent.n };
        }
        const since = ARGS.since;
        const [events] = await sql`select count(*)::int as n, count(distinct user_hash)::int as users,
            count(*) filter (where computer_id is null and correlation_id is null)::int as identity_free, min(received_at) as first_at
            from public.ezil_error_events where site = ${SITE} and code = ${CODE} and received_at >= ${since}::timestamptz`;
        const alerts = await sql`select event_class, site, code, distinct_users, event_count, created_at, attempts,
            accepted_at is not null as accepted, provider_message_id is not null as has_provider_receipt
            from public.ezil_telemetry_alerts where code = ${CODE} and created_at >= ${since}::timestamptz order by created_at`;
        let trace = null;
        if (ARGS.clientRequestId) {
            trace = await sql`select outcome, received_at, metadata->'attempts' as attempts, metadata->'wireBytes' as wire_bytes,
                metadata->'offered' as offered, (metadata->>'clientRequestId') = ${ARGS.clientRequestId} as client_id_matches
                from public.ezil_ai_request_traces where received_at >= ${since}::timestamptz - interval '5 minutes'
                and (request_id::text = ${ARGS.clientRequestId} or position(${ARGS.clientRequestId} in metadata::text) > 0)`;
        }
        const checks = {
            oneIdentityFreeEvent: events.n === 1 && events.identity_free === 1,
            oneQueuedUnsentAlert: alerts.length === 1 && alerts[0].attempts === 0 && !alerts[0].accepted && !alerts[0].has_provider_receipt
                && alerts[0].site === SITE && alerts[0].distinct_users === 1,
            traceNothingSent: trace === null ? null : trace.length === 1 && trace[0].outcome === 'failed' && Number(trace[0].attempts) === 0
                && trace[0].wire_bytes === null,
            mailStillOff: !mailKeySet,
        };
        return { mode: 'verify', since, checks, events, alerts, trace, health, queue };
    });
    console.log(JSON.stringify(result));
}
main().catch(error => { console.error('read_failed', error.code || error.name || 'Error'); process.exitCode = 1; }).finally(() => db.end({ timeout: 1 }));
