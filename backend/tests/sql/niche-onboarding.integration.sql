\set ON_ERROR_STOP on
BEGIN;

DO $$
DECLARE definition text;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO definition
  FROM pg_constraint
  WHERE conname = 'operational_onboarding_business_type_check';

  IF definition IS NULL
    OR definition NOT LIKE '%''servicos''%'
    OR definition NOT LIKE '%''comercio''%'
    OR definition NOT LIKE '%''servicos_e_comercio''%'
  THEN
    RAISE EXCEPTION 'NICHE_ONBOARDING_CONSTRAINT_INCOMPLETE';
  END IF;

  -- Os nichos antigos não podem mais ser aceitos (F0-B3/B6).
  IF definition LIKE '%''other''%'
    OR definition LIKE '%''clothing_store''%'
    OR definition LIKE '%''retail_store''%'
  THEN
    RAISE EXCEPTION 'NICHE_ONBOARDING_CONSTRAINT_ACCEPTS_LEGACY_NICHES';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'operational_onboarding_audit_events'
      AND column_name = 'activated_modules'
      AND data_type = 'jsonb'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'operational_onboarding_audit_events'
      AND column_name = 'niche_package'
      AND data_type = 'jsonb'
  ) THEN
    RAISE EXCEPTION 'NICHE_ONBOARDING_RECEIPT_COLUMNS_MISSING';
  END IF;
END;
$$;

-- INSERT negativo: um nicho antigo é recusado pela restrição e um perfil da v1 é aceito.
-- Gatilhos e FKs ficam desligados só nesta transação (desfeita no fim) para isolar a CHECK.
SET LOCAL session_replication_role = replica;

DO $$
DECLARE violated text;
BEGIN
  BEGIN
    INSERT INTO operational_onboarding_audit_events (
      id, tenant_id, company_id, onboarding_request_id, actor_id, action, activation_status,
      request_id, occurred_at, business_type, activated_modules, unavailable_modules
    ) VALUES (
      gen_random_uuid(), 'tenant-contract', 'company-contract', gen_random_uuid(), 'actor-contract',
      'onboarding.completed', 'profile_complete', 'req-legacy', now(), 'clothing_store', '[]'::jsonb, '[]'::jsonb
    );
    RAISE EXCEPTION 'NICHE_ONBOARDING_LEGACY_VALUE_ACCEPTED';
  EXCEPTION WHEN check_violation THEN
    GET STACKED DIAGNOSTICS violated = CONSTRAINT_NAME;
    IF violated IS DISTINCT FROM 'operational_onboarding_business_type_check' THEN
      RAISE EXCEPTION 'NICHE_ONBOARDING_WRONG_CONSTRAINT: %', violated;
    END IF;
  END;

  INSERT INTO operational_onboarding_audit_events (
    id, tenant_id, company_id, onboarding_request_id, actor_id, action, activation_status,
    request_id, occurred_at, business_type, activated_modules, unavailable_modules
  ) VALUES (
    gen_random_uuid(), 'tenant-contract', 'company-contract', gen_random_uuid(), 'actor-contract',
    'onboarding.completed', 'profile_complete', 'req-v1', now(), 'servicos', '[]'::jsonb, '[]'::jsonb
  );
END;
$$;

ROLLBACK;
SELECT 'NICHE_ONBOARDING_DATABASE_INTEGRATION_OK' AS result;
