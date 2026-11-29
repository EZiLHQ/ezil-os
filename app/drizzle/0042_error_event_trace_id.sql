-- TRACE-PLAN Phase 0 (incident da062ae8): the shell's session trace on each telemetry event, so one report id can join
-- every layer. Additive only: a nullable column and a plain index. Rows written before this have no trace. The app
-- probes for the column before writing it (telemetry/ingest.ts), so it may ship before this is applied.
ALTER TABLE public.ezil_error_events ADD COLUMN trace_id uuid;
CREATE INDEX idx_ezil_error_events_trace_time ON public.ezil_error_events (trace_id, received_at);
