-- Manual SMS blast jobs (test-then-bulk) processed by /api/cron/sms-dispatch.
-- Additive only. Used for one-shot marketing sends that must remessage
-- recipients who already got the same template (Mission Control sendBatch
-- semantics), which the quiet-hours promo queue deliberately refuses.

CREATE TABLE IF NOT EXISTS public.sms_blast_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  template_id text NOT NULL,
  campaign_id text NOT NULL UNIQUE,
  -- pending: seeded, waiting for cron
  -- testing: only phase=test recipients are claimed
  -- running: phase=bulk recipients are claimed
  -- paused | done | cancelled
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','testing','running','paused','done','cancelled')),
  register_url text,
  chunk_size integer NOT NULL DEFAULT 120,
  meta jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz
);

CREATE TABLE IF NOT EXISTS public.sms_blast_recipients (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id uuid NOT NULL REFERENCES public.sms_blast_jobs(id) ON DELETE CASCADE,
  mobile text NOT NULL,
  normalized_mobile text NOT NULL,
  first_name text,
  lead_id uuid,
  audience_bucket text,
  -- test rows must deliver before bulk is armed
  phase text NOT NULL DEFAULT 'bulk'
    CHECK (phase IN ('test','bulk')),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','claimed','sent','failed','skipped')),
  skip_reason text,
  last_error text,
  log_id uuid,
  claimed_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (job_id, normalized_mobile)
);

CREATE INDEX IF NOT EXISTS sms_blast_recipients_claim_idx
  ON public.sms_blast_recipients (job_id, phase, status, created_at)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS sms_blast_jobs_active_idx
  ON public.sms_blast_jobs (status, updated_at DESC)
  WHERE status IN ('testing','running','pending');

-- Atomic claim of the next chunk for an active job + phase.
CREATE OR REPLACE FUNCTION public.sms_blast_claim(
  p_job_id uuid,
  p_phase text,
  p_limit integer DEFAULT 120
)
RETURNS SETOF public.sms_blast_recipients
LANGUAGE plpgsql
AS $$
BEGIN
  RETURN QUERY
  WITH due AS (
    SELECT id
    FROM public.sms_blast_recipients
    WHERE job_id = p_job_id
      AND phase = p_phase
      AND status = 'pending'
    ORDER BY created_at ASC
    LIMIT GREATEST(1, LEAST(coalesce(p_limit, 120), 250))
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.sms_blast_recipients r
  SET status = 'claimed',
      claimed_at = now()
  FROM due
  WHERE r.id = due.id
  RETURNING r.*;
END;
$$;
