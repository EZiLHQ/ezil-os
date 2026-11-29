-- Elastic warm pool (founder 2026-11-29): the last time each user made a signed-in EZiL OS request, so the AWS warm
-- pool warms only while someone who could open a computer is around and scales back when nobody is. One row per user,
-- overwritten in place (no history); readers count rows seen in the last ten minutes. Additive only. The app probes
-- for this table and keeps today's behaviour (floor and recent opens only) until it exists.
CREATE TABLE public.ezil_compute_presence (user_id uuid NOT NULL, seen_at timestamptz NOT NULL);
CREATE UNIQUE INDEX ezil_compute_presence_user_uidx ON public.ezil_compute_presence (user_id);
CREATE INDEX idx_ezil_compute_presence_seen ON public.ezil_compute_presence (seen_at);
ALTER TABLE public.ezil_compute_presence ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.ezil_compute_presence FROM public, anon, authenticated;
