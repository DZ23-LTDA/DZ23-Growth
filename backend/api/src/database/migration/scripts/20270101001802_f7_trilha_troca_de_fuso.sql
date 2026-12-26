-- F7-LOTE-IA, parte 3: a troca de fuso que recua a abertura do "Caixa da empresa" fica na trilha da empresa. Roda na transação do motor, como
-- dz23_migrator.
--
-- A função é a da 20261222000899, com as mesmas condições. O que muda: quando a data recua, grava uma linha em audit_trail com a data antiga e a
-- nova, na mesma transação da troca. Sem recuo, nada é gravado. A trilha da troca do fuso em si continua sendo a de quem a fez.
-- Dono, SECURITY DEFINER, search_path e privilégios da função são os mesmos. Reversão manual: scripts/down/20270101001802_f7_trilha_troca_de_fuso.sql.
SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f7fuso_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_TRILHA_FUSO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regprocedure('dz23_private.companies_timezone_opening_date()') IS NULL OR pg_catalog.to_regclass('public.audit_trail') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F7_TRILHA_FUSO_DEPENDENCY_MISSING:%', 'companies_timezone_opening_date (20261222000899) e audit_trail (20261201120000)';
  END IF;
END
$f7fuso_role$;

CREATE OR REPLACE FUNCTION dz23_private.companies_timezone_opening_date() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $opening$
DECLARE
  v_account uuid;
  v_before date;
  v_after date := (pg_catalog.now() AT TIME ZONE NEW.timezone)::date;
BEGIN
  -- A linha fica travada: quem altera a conta ao mesmo tempo é visto aqui ou espera.
  SELECT account.id, account.opening_date INTO v_account, v_before
    FROM public.fin_bank_accounts AS account
   WHERE account.tenant_id = NEW.tenant_id
     AND account.company_id = NEW.id::text
     AND account.id = dz23_private.deterministic_uuid('dz23:f3:finance-default-account:v1', ARRAY[NEW.tenant_id, NEW.id::text, 'caixa'])
     AND account.created_by = 'sistema:padroes-financeiro-f3'
     AND account.updated_by IS NULL
     AND account.opening_balance_cents = 0
     AND account.opening_date > v_after
     FOR UPDATE;
  IF v_account IS NULL THEN
    RETURN NULL;
  END IF;
  UPDATE public.fin_bank_accounts AS account
     SET opening_date = v_after
   WHERE account.tenant_id = NEW.tenant_id AND account.company_id = NEW.id::text AND account.id = v_account;
  INSERT INTO public.audit_trail (tenant_id, company_id, actor_id, actor_kind, action, resource, record_id, summary, changes)
  VALUES (NEW.tenant_id, NEW.id::text, 'sistema:troca-de-fuso', 'system', 'finance.bank_account.update', 'fin_bank_accounts', v_account::text,
          'Abertura do Caixa da empresa passou de ' || pg_catalog.to_char(v_before, 'DD/MM/YYYY') || ' para ' || pg_catalog.to_char(v_after, 'DD/MM/YYYY')
            || ' porque o fuso horário da empresa mudou',
          pg_catalog.jsonb_build_object('openingDate', pg_catalog.jsonb_build_array(v_before::text, v_after::text)));
  RETURN NULL;
END;
$opening$;

-- Conferência final: qualquer desvio desfaz a migração inteira.
DO $f7fuso_check$
DECLARE
  v_function oid := 'dz23_private.companies_timezone_opening_date()'::pg_catalog.regprocedure::oid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p WHERE p.oid = v_function AND p.prosecdef AND p.proconfig = ARRAY['search_path=pg_catalog']
                  AND p.proowner = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'dz23_migrator')) THEN
    RAISE EXCEPTION 'DZ23_F7_TRILHA_FUSO_FUNCTION_UNSAFE';
  END IF;
  IF pg_catalog.has_function_privilege('dz23_app', v_function, 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F7_TRILHA_FUSO_PRIVILEGE';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid = 'public.companies'::pg_catalog.regclass
                  AND tgname = 'trg_companies_timezone_opening_date' AND tgenabled = 'O' AND tgfoid = v_function) THEN
    RAISE EXCEPTION 'DZ23_F7_TRILHA_FUSO_TRIGGER_MISSING';
  END IF;
END
$f7fuso_check$;

SET LOCAL search_path TO DEFAULT;
