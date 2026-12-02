-- The installer and the user's store share one active version per computer/app.
-- The server owns all transitions, including retry after a lost installer response.
CREATE TABLE public.ezil_app_installations (
    computer_id uuid NOT NULL REFERENCES public.ezil_computers(id) ON DELETE CASCADE,
    user_id uuid NOT NULL,
    app_id text NOT NULL,
    version text NOT NULL,
    manifest jsonb NOT NULL,
    reviewed boolean NOT NULL,
    state text NOT NULL CHECK (state IN ('installing', 'installed', 'failed', 'removing')),
    error text,
    operation_id uuid NOT NULL,
    started_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (computer_id, app_id, version),
    UNIQUE (computer_id, app_id)
);
ALTER TABLE public.ezil_app_installations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.ezil_app_installations FROM public, anon, authenticated;
