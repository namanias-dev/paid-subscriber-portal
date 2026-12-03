-- Per-recipient variable bag for blast jobs (login_code, item_short, etc.).
ALTER TABLE public.sms_blast_recipients
  ADD COLUMN IF NOT EXISTS variables jsonb NOT NULL DEFAULT '{}'::jsonb;
