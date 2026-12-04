# Pinned 0038 operator schema operation

This is an explicit extension of `billing-staging-schema.mjs`, using its destination
validation, sanitized libpq fields, system identifier guard and `psql -X
--no-password -v ON_ERROR_STOP=1 --single-transaction`. It executes only
`app/drizzle/0038_operator_access_overrides.sql`, SHA-256
`04ae74d9fe1b34cd26a72bec5d85ee5213cfcfc7389c3560268acab06901d0d0`.
The source bytes, old migrations, journals, production migration manifest and guard
remain unchanged. Ordinary apply and `--native-production` do not select 0038.
Neither `--only` nor baseline accepts 0038.

Commands below document the operator API; they are not evidence of a hosted run.
Supply `BILLING_STAGING_DATABASE_URL` through existing approved custody. Do not put
it in command arguments, reports or shell history. Replace the identity placeholders
with the independently reviewed destination evidence. Supported targets are
`aws-production` (existing localhost:5432 guard) and `aws-preview` (existing preview
guard). The URL, system identifier, session role and database must all agree.

```sh
node app/scripts/billing-staging-schema.mjs plan \
  --operator-access-overrides --target aws-production \
  --expect-system-id SYSTEM_ID --expect-role postgres --expect-database DATABASE

node app/scripts/billing-staging-schema.mjs apply --yes \
  --operator-access-overrides --target aws-production \
  --expect-system-id SYSTEM_ID --expect-role postgres --expect-database DATABASE \
  --expect-event-trigger-sha256 REVIEWED_TRIGGER_SHA256

node app/scripts/billing-staging-schema.mjs rollback-preflight \
  --operator-access-overrides --target aws-production \
  --expect-system-id SYSTEM_ID --expect-role postgres --expect-database DATABASE
```

`postgres` or `supabase_admin` is an explicit identity pin, not a role switch. The
three owned tables and audit function must be owned by that same role. Other
ownership layouts, extra indexes/constraints, partial installations, unexpected
policies, client access, or receipt drift require separate proved reconciliation;
this command performs none. Existing unsafe receipt ACLs must use their separate
reviewed hardening procedure before 0038, never an implicit privilege repair here.

Migration dependency order is **0019 → 0020 → 0023 → 0038**. Exact apply receipts and
complete catalogs for these prerequisites are mandatory; the runner does not
apply or baseline prerequisites. It validates all existing ledger entries against
reviewed source hashes, including the existing all-or-none native receipt set.
An unknown 0034 receipt continues to fail until the integrator repairs its missing
manifest source. Manifest recognition never makes another SQL file executable.

Only two catalog/history pairs are supported: exact old schema without a 0038
receipt, and complete installed schema with the exact 0038 apply receipt. Both
assignments and immutable audit definitions are compared, including every column,
default, collation, constraint and index definition, index validity/readiness,
RLS/revokes and append-only function/trigger. A fully installed schema without its
receipt cannot be adopted or baselined. A receipt without its schema cannot replay.

Plan and rollback preflight run in a real **REPEATABLE READ, READ ONLY** transaction.
They take access-share locks and attest effective role/database matches,
transaction read-only/isolation, search path, timeouts, row security and string and
message settings. Missing, inaccessible, malformed or unexpected evidence yields
`availability=unknown; HOLD` and exit 1; it never becomes a zero count.
`not-installed` means the exact old schema was proved, including its ordinary-slot
counts. `installed` means the complete 0038 catalog and receipt were proved.
No assignment values, IDs, email addresses, raw SQL result envelopes or raw errors
are printed. The event-trigger fingerprint is catalog evidence, not row data.

Count semantics use the transaction's PostgreSQL `now()`:

- `stored`: all rows of that kind; `set`: `ended_at IS NULL`, including expired and future rows.
- `active`: unended, `starts_at <= now()` and `ends_at IS NULL OR ends_at > now()`.
- `expired`: unended with `ends_at <= now()`; equality is expired.
- `future`: unended with `starts_at > now()`; `ended`: explicitly ended rows.
- `until_revoked`: unended rows with null expiry, including future rows;
  `overrides_active_until_revoked` narrows that to active overrides.
- Active override counts distinguish Free and paid. Ordinary counts cover the
  independent ordinary slot. Coexisting counts count accounts with both kinds
  set/active, without returning account identifiers.

Apply independently repeats the checks and counts under the existing advisory
transaction lock, share-row-exclusive ledger lock, access-exclusive assignments
lock and share audit lock. It then executes the exact pinned SQL string and inserts
its receipt inside the same transaction. Postflight repeats schema/history and
event-trigger checks. Internal SHA-256 comparisons verify existing assignments,
audit rows and prior receipts are unchanged (the new false default is normalized).
Neither these row hashes nor their input values are returned. Any SQL error rolls
back the DDL and receipt together. Replay verifies current schema/history and
leaves the receipt timestamp and object identities unchanged. On a lost connection,
treat outcome as unknown and run this read-only plan before retrying.

Rollback preflight **always exits 2 (HOLD)** after a successful observation. A
separately proved compatible-reader target is required even with zero grants.
The coordinator binds that target's source/image and control-source hashes after
reviewing both workers' results; this runner does not accept an arbitrary hash as
proof of compatibility. Retain 0038 and all additive schema/history on application
rollback. Do not delete database objects/data or end grants to make an old reader
appear safe. Counts are observations and cannot authorize a downgrade.

Local qualification uses in-memory PGlite PostgreSQL 17. It executes actual SQL, including lock statements. This PGlite build reports an
empty `pg_locks` inventory, so held-lock evidence and cross-session lock contention
remain unqualified, along with network failures,
provider behavior, another PostgreSQL version, or a hosted catalog. Large ledgers
may hit the fixed timeout/memory limit during in-transaction preservation hashing;
that must produce HOLD rather than a relaxed guard. All privileged DDL must follow
the existing serialized operator procedure. No hosted state has been observed.
