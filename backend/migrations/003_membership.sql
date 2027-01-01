-- Membership layer: Stripe Billing, Stripe Identity badge, company claim and staff affiliation, Google Calendar mirror.
-- Apply after 001 and 002. Safe to re-run: it drops nothing that holds data.

-- ---------------------------------------------------------------------------------------------------------------
-- Billing
-- ---------------------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.billing_customers (
  user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  stripe_customer_id TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.subscriptions (
  stripe_subscription_id TEXT PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  stripe_customer_id TEXT NOT NULL,
  status TEXT NOT NULL,
  price_id TEXT,
  billing_interval TEXT,
  currency TEXT,
  current_period_end TIMESTAMPTZ,
  cancel_at TIMESTAMPTZ,
  latest_invoice_id TEXT,
  last_paid_invoice_id TEXT,
  last_paid_at TIMESTAMPTZ,
  payment_failed_at TIMESTAMPTZ,
  refunded_invoice_id TEXT,
  synced_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_subscriptions_user ON public.subscriptions(user_id);

-- One row per Stripe event that has been applied. The primary key is what makes a redelivery a no-op.
CREATE TABLE IF NOT EXISTS public.stripe_events (
  event_id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION public.has_pro(p_user UUID) RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.subscriptions s
    WHERE s.user_id = p_user
      AND s.status IN ('active', 'trialing')
      -- a full refund of the current invoice takes the plan away until a later invoice is paid
      AND (s.refunded_invoice_id IS NULL OR s.refunded_invoice_id IS DISTINCT FROM s.latest_invoice_id)
  );
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- Identity: the badge lives on profiles, which users can edit, so a trigger keeps the badge columns out of reach
-- ---------------------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.profiles (
  user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  display_name TEXT CHECK (char_length(display_name) <= 120),
  identity_verified BOOLEAN NOT NULL DEFAULT FALSE,
  identity_verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION public.protect_identity_badge() RETURNS TRIGGER
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  -- current_user is the API role of the caller; the event function below runs as the table owner
  IF current_user IN ('anon', 'authenticated') THEN
    IF TG_OP = 'INSERT' AND (NEW.identity_verified OR NEW.identity_verified_at IS NOT NULL) THEN
      RAISE EXCEPTION 'identity_verified is set by the identity check only' USING ERRCODE = '42501';
    END IF;
    IF TG_OP = 'UPDATE' AND (NEW.identity_verified IS DISTINCT FROM OLD.identity_verified
        OR NEW.identity_verified_at IS DISTINCT FROM OLD.identity_verified_at) THEN
      RAISE EXCEPTION 'identity_verified is set by the identity check only' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS protect_identity_badge ON public.profiles;
CREATE TRIGGER protect_identity_badge BEFORE INSERT OR UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.protect_identity_badge();

CREATE TABLE IF NOT EXISTS public.identity_verifications (
  user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  status TEXT NOT NULL,
  last_error_code TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------------------------------------------
-- Applying one Stripe event: the ledger row and the change commit together or not at all
-- ---------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.apply_stripe_event(p_event_id TEXT, p_type TEXT, p_change JSONB) RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  s JSONB := p_change -> 'subscription';
  i JSONB := p_change -> 'identity';
  v_user UUID;
BEGIN
  INSERT INTO public.stripe_events (event_id, type) VALUES (p_event_id, p_type) ON CONFLICT (event_id) DO NOTHING;
  IF NOT FOUND THEN
    RETURN 'duplicate';
  END IF;

  IF s IS NOT NULL THEN
    v_user := (s ->> 'user_id')::UUID;
    INSERT INTO public.billing_customers (user_id, stripe_customer_id)
      VALUES (v_user, s ->> 'customer_id') ON CONFLICT DO NOTHING;
    INSERT INTO public.subscriptions AS t (stripe_subscription_id, user_id, stripe_customer_id, status, price_id,
        billing_interval, currency, current_period_end, cancel_at, latest_invoice_id, synced_at)
      VALUES (s ->> 'id', v_user, s ->> 'customer_id', s ->> 'status', s ->> 'price_id', s ->> 'interval',
        s ->> 'currency', (s ->> 'current_period_end')::TIMESTAMPTZ, (s ->> 'cancel_at')::TIMESTAMPTZ,
        s ->> 'latest_invoice_id', (s ->> 'synced_at')::TIMESTAMPTZ)
      ON CONFLICT (stripe_subscription_id) DO UPDATE SET
        status = EXCLUDED.status, price_id = EXCLUDED.price_id, billing_interval = EXCLUDED.billing_interval,
        currency = EXCLUDED.currency, current_period_end = EXCLUDED.current_period_end,
        cancel_at = EXCLUDED.cancel_at, latest_invoice_id = EXCLUDED.latest_invoice_id,
        synced_at = EXCLUDED.synced_at, updated_at = now()
      -- Stripe does not deliver events in order: an older read of the subscription never overwrites a newer one
      WHERE t.synced_at <= EXCLUDED.synced_at;

    IF p_change ? 'paid_invoice_id' THEN
      UPDATE public.subscriptions SET last_paid_invoice_id = p_change ->> 'paid_invoice_id', last_paid_at = now(),
        payment_failed_at = NULL, updated_at = now() WHERE stripe_subscription_id = s ->> 'id';
    END IF;
    IF p_change ? 'failed_invoice_id' THEN
      UPDATE public.subscriptions SET payment_failed_at = now(), updated_at = now()
        WHERE stripe_subscription_id = s ->> 'id';
    END IF;
    IF p_change ? 'refunded_invoice_id' THEN
      UPDATE public.subscriptions SET refunded_invoice_id = p_change ->> 'refunded_invoice_id', updated_at = now()
        WHERE stripe_subscription_id = s ->> 'id';
    END IF;
  END IF;

  IF i IS NOT NULL THEN
    v_user := (i ->> 'user_id')::UUID;
    -- only the session this user started last may move their status
    UPDATE public.identity_verifications SET status = i ->> 'status', last_error_code = i ->> 'last_error_code',
      updated_at = now()
      WHERE user_id = v_user AND session_id = i ->> 'session_id' AND status <> 'verified';
    IF FOUND AND i ->> 'status' = 'verified' THEN
      INSERT INTO public.profiles (user_id, identity_verified, identity_verified_at) VALUES (v_user, TRUE, now())
        ON CONFLICT (user_id) DO UPDATE SET identity_verified = TRUE, identity_verified_at = now();
    END IF;
  END IF;

  RETURN 'applied';
END;
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- Companies and staff affiliation
-- ---------------------------------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.public_mail_domains (domain TEXT PRIMARY KEY);
INSERT INTO public.public_mail_domains (domain)
SELECT unnest(string_to_array(
  'gmail.com,googlemail.com,yahoo.com,yahoo.co.uk,ymail.com,rocketmail.com,outlook.com,hotmail.com,hotmail.co.uk,live.com,live.co.uk,msn.com,icloud.com,me.com,mac.com,aol.com,proton.me,protonmail.com,pm.me,gmx.com,gmx.de,gmx.net,mail.com,zoho.com,yandex.com,yandex.ru,mail.ru,fastmail.com,hey.com,tutanota.com,tuta.com,qq.com,163.com,126.com,web.de,btinternet.com,sky.com,virginmedia.com,talktalk.net,comcast.net,verizon.net,att.net,orange.fr,free.fr,libero.it,rediffmail.com,naver.com,mailinator.com', ','))
ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS public.companies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 2 AND 120),
  domain TEXT NOT NULL UNIQUE,
  join_policy TEXT NOT NULL DEFAULT 'approval' CHECK (join_policy IN ('auto', 'approval')),
  claimed_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.company_affiliations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'staff' CHECK (role IN ('admin', 'staff')),
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'revoked')),
  requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at TIMESTAMPTZ,
  decided_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  UNIQUE (company_id, user_id)
);

CREATE TABLE IF NOT EXISTS public.affiliation_audit (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  affiliation_id UUID NOT NULL,
  subject_user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  actor_user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  action TEXT NOT NULL CHECK (action IN ('claimed', 'requested', 'auto_approved', 'approved', 'revoked')),
  at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- The domain is always read from the signed-in account, never passed in by the caller.
CREATE OR REPLACE FUNCTION public.my_confirmed_company_domain() RETURNS TEXT
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_email TEXT;
  v_confirmed TIMESTAMPTZ;
  v_domain TEXT;
BEGIN
  SELECT email, email_confirmed_at INTO v_email, v_confirmed FROM auth.users WHERE id = auth.uid();
  IF v_email IS NULL THEN
    RAISE EXCEPTION 'sign in first' USING ERRCODE = '42501';
  END IF;
  IF v_confirmed IS NULL THEN
    RAISE EXCEPTION 'confirm your email address first' USING ERRCODE = '42501';
  END IF;
  v_domain := lower(split_part(v_email, '@', 2));
  IF EXISTS (SELECT 1 FROM public.public_mail_domains p WHERE p.domain = v_domain) THEN
    RAISE EXCEPTION '% is a public mail domain; use your company email', v_domain USING ERRCODE = '22023';
  END IF;
  RETURN v_domain;
END;
$$;

CREATE OR REPLACE FUNCTION public.is_company_admin(p_company UUID) RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (SELECT 1 FROM public.company_affiliations a
    WHERE a.company_id = p_company AND a.user_id = auth.uid() AND a.role = 'admin' AND a.status = 'approved');
$$;

CREATE OR REPLACE FUNCTION public.is_company_member(p_company UUID) RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (SELECT 1 FROM public.company_affiliations a
    WHERE a.company_id = p_company AND a.user_id = auth.uid() AND a.status <> 'revoked');
$$;

CREATE OR REPLACE FUNCTION public.company_for_my_domain()
RETURNS TABLE (id UUID, name TEXT, domain TEXT, join_policy TEXT)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT c.id, c.name, c.domain, c.join_policy FROM public.companies c
  WHERE c.domain = public.my_confirmed_company_domain();
$$;

CREATE OR REPLACE FUNCTION public.claim_company(p_name TEXT, p_join_policy TEXT DEFAULT 'approval') RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_domain TEXT := public.my_confirmed_company_domain();
  v_company UUID;
  v_affiliation UUID;
BEGIN
  INSERT INTO public.companies (name, domain, join_policy, claimed_by)
    VALUES (btrim(p_name), v_domain, p_join_policy, auth.uid())
    ON CONFLICT (domain) DO NOTHING RETURNING id INTO v_company;
  IF v_company IS NULL THEN
    RAISE EXCEPTION 'the company for % is already claimed', v_domain USING ERRCODE = '23505';
  END IF;
  INSERT INTO public.company_affiliations (company_id, user_id, email, role, status, decided_at, decided_by)
    SELECT v_company, u.id, u.email, 'admin', 'approved', now(), u.id FROM auth.users u WHERE u.id = auth.uid()
    RETURNING id INTO v_affiliation;
  INSERT INTO public.affiliation_audit (company_id, affiliation_id, subject_user_id, actor_user_id, action)
    VALUES (v_company, v_affiliation, auth.uid(), auth.uid(), 'claimed');
  RETURN v_company;
END;
$$;

CREATE OR REPLACE FUNCTION public.join_company() RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_domain TEXT := public.my_confirmed_company_domain();
  v_company public.companies%ROWTYPE;
  v_affiliation public.company_affiliations%ROWTYPE;
BEGIN
  SELECT * INTO v_company FROM public.companies WHERE domain = v_domain;
  IF v_company.id IS NULL THEN
    RAISE EXCEPTION 'no company has claimed % yet', v_domain USING ERRCODE = 'P0002';
  END IF;
  INSERT INTO public.company_affiliations (company_id, user_id, email, status, decided_at)
    SELECT v_company.id, u.id, u.email,
      CASE WHEN v_company.join_policy = 'auto' THEN 'approved' ELSE 'pending' END,
      CASE WHEN v_company.join_policy = 'auto' THEN now() END
    FROM auth.users u WHERE u.id = auth.uid()
    ON CONFLICT (company_id, user_id) DO NOTHING
    RETURNING * INTO v_affiliation;
  IF v_affiliation.id IS NULL THEN
    -- asking again changes nothing, so a revoked person cannot re-join by themselves
    RETURN (SELECT status FROM public.company_affiliations WHERE company_id = v_company.id AND user_id = auth.uid());
  END IF;
  INSERT INTO public.affiliation_audit (company_id, affiliation_id, subject_user_id, actor_user_id, action)
    VALUES (v_company.id, v_affiliation.id, auth.uid(), auth.uid(),
      CASE WHEN v_affiliation.status = 'approved' THEN 'auto_approved' ELSE 'requested' END);
  RETURN v_affiliation.status;
END;
$$;

CREATE OR REPLACE FUNCTION public.decide_affiliation(p_affiliation UUID, p_decision TEXT) RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v public.company_affiliations%ROWTYPE;
  v_status TEXT;
BEGIN
  IF p_decision NOT IN ('approve', 'revoke') THEN
    RAISE EXCEPTION 'decision must be approve or revoke' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v FROM public.company_affiliations WHERE id = p_affiliation FOR UPDATE;
  -- one answer for "no such row" and "not your company", so ids cannot be probed
  IF v.id IS NULL OR NOT public.is_company_admin(v.company_id) THEN
    RAISE EXCEPTION 'only an admin of that company can do this' USING ERRCODE = '42501';
  END IF;
  IF v.user_id = auth.uid() THEN
    RAISE EXCEPTION 'an admin cannot change their own affiliation' USING ERRCODE = '22023';
  END IF;
  v_status := CASE p_decision WHEN 'approve' THEN 'approved' ELSE 'revoked' END;
  IF v.status = v_status THEN
    RETURN v_status;
  END IF;
  UPDATE public.company_affiliations SET status = v_status, decided_at = now(), decided_by = auth.uid() WHERE id = v.id;
  INSERT INTO public.affiliation_audit (company_id, affiliation_id, subject_user_id, actor_user_id, action)
    VALUES (v.company_id, v.id, v.user_id, auth.uid(), v_status);
  RETURN v_status;
END;
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- Google Calendar
-- ---------------------------------------------------------------------------------------------------------------
ALTER TABLE public.executions ADD COLUMN IF NOT EXISTS scheduled_job_id UUID
  REFERENCES public.scheduled_jobs(id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS public.calendar_connections (
  user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  calendar_id TEXT NOT NULL,
  refresh_token_encrypted TEXT NOT NULL,
  sync_token TEXT,
  last_synced_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.calendar_events (
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  google_event_id TEXT NOT NULL,
  summary TEXT,
  starts_at TIMESTAMPTZ,
  ends_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, google_event_id)
);

CREATE TABLE IF NOT EXISTS public.calendar_run_events (
  execution_id UUID PRIMARY KEY REFERENCES public.executions(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  google_event_id TEXT NOT NULL,
  written_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------------------------------------------
-- Row level security and grants. Users read their own rows; every write that matters goes through the API
-- (service role) or the SECURITY DEFINER functions above.
-- ---------------------------------------------------------------------------------------------------------------
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['billing_customers','subscriptions','stripe_events','profiles','identity_verifications',
    'public_mail_domains','companies','company_affiliations','affiliation_audit','calendar_connections',
    'calendar_events','calendar_run_events'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM anon, authenticated', t);
    EXECUTE format('GRANT ALL ON public.%I TO service_role', t);
  END LOOP;
END $$;

GRANT SELECT ON public.billing_customers, public.subscriptions, public.profiles, public.identity_verifications,
  public.companies, public.company_affiliations, public.affiliation_audit, public.calendar_events,
  public.calendar_run_events TO authenticated;
GRANT INSERT, UPDATE ON public.profiles TO authenticated;

DROP POLICY IF EXISTS own_rows ON public.billing_customers;
CREATE POLICY own_rows ON public.billing_customers FOR SELECT USING (auth.uid() = user_id);
DROP POLICY IF EXISTS own_rows ON public.subscriptions;
CREATE POLICY own_rows ON public.subscriptions FOR SELECT USING (auth.uid() = user_id);
DROP POLICY IF EXISTS own_rows ON public.identity_verifications;
CREATE POLICY own_rows ON public.identity_verifications FOR SELECT USING (auth.uid() = user_id);
DROP POLICY IF EXISTS own_rows ON public.calendar_events;
CREATE POLICY own_rows ON public.calendar_events FOR SELECT USING (auth.uid() = user_id);
DROP POLICY IF EXISTS own_rows ON public.calendar_run_events;
CREATE POLICY own_rows ON public.calendar_run_events FOR SELECT USING (auth.uid() = user_id);

DROP POLICY IF EXISTS own_profile_read ON public.profiles;
CREATE POLICY own_profile_read ON public.profiles FOR SELECT USING (auth.uid() = user_id);
DROP POLICY IF EXISTS own_profile_insert ON public.profiles;
CREATE POLICY own_profile_insert ON public.profiles FOR INSERT WITH CHECK (auth.uid() = user_id);
DROP POLICY IF EXISTS own_profile_update ON public.profiles;
CREATE POLICY own_profile_update ON public.profiles FOR UPDATE USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS member_read ON public.companies;
CREATE POLICY member_read ON public.companies FOR SELECT USING (public.is_company_member(id));
DROP POLICY IF EXISTS own_or_admin_read ON public.company_affiliations;
CREATE POLICY own_or_admin_read ON public.company_affiliations FOR SELECT
  USING (auth.uid() = user_id OR public.is_company_admin(company_id));
DROP POLICY IF EXISTS admin_read ON public.affiliation_audit;
CREATE POLICY admin_read ON public.affiliation_audit FOR SELECT USING (public.is_company_admin(company_id));

REVOKE EXECUTE ON FUNCTION public.apply_stripe_event(TEXT, TEXT, JSONB), public.has_pro(UUID)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_stripe_event(TEXT, TEXT, JSONB), public.has_pro(UUID) TO service_role;
REVOKE EXECUTE ON FUNCTION public.claim_company(TEXT, TEXT), public.join_company(), public.decide_affiliation(UUID, TEXT),
  public.company_for_my_domain(), public.my_confirmed_company_domain() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.claim_company(TEXT, TEXT), public.join_company(), public.decide_affiliation(UUID, TEXT),
  public.company_for_my_domain() TO authenticated;
