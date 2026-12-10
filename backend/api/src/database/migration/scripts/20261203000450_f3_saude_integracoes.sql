-- F3-F1 (item 27 da F2): saúde das integrações — o último resultado da verificação de cada provedor
-- externo por empresa ("funcionou pela última vez em") e a saúde das rotinas do worker do financeiro.
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Só cria (1 tabela, 2 funções,
-- 1 gatilho); não altera tabela existente nem apaga dado.
--
-- Proteções:
--   1. provider_health_checks: uma linha por (inquilino, empresa, provedor). RLS ligado e forçado;
--      políticas provider_health_checks_app_select|insert|update pela empresa da transação
--      (dz23.tenant_id/dz23.company_id; sem escopo, nada) e _migrator. Sem DELETE (linha é trocada, não
--      apagada). dz23_app com SELECT, INSERT e UPDATE só nas colunas do resultado; os demais papéis de
--      execução não alcançam a tabela.
--   2. Texto sem segredo: status fechado, mensagem até 500, latência entre 0 e 600 000 ms, autoria não
--      vazia; updated_at pelo banco; id do provedor em kebab-case (ou worker:<rotina>).
--   3. dz23_private.f3_record_finance_worker_health(inquilino, empresa, rotina, ok, quando): o worker
--      (papel dz23_scheduler, sem sessão de empresa) grava a saúde de cada (rotina, empresa) na linha
--      'worker:<rotina>'. SECURITY DEFINER, dono dz23_migrator, search_path = pg_catalog, EXECUTE só para
--      dz23_scheduler; confere que a empresa é do inquilino; não lê variável de sessão; conta as falhas
--      seguidas no banco (3 ou mais → degradado; sucesso zera); resultado mais velho que o gravado é
--      ignorado (duas instâncias fora de ordem).
-- Bloco final (falha fechada): RLS, políticas, privilégios, gatilho, funções (dono, search_path, ACL) e
-- dono (proowner) de TODA função SECURITY DEFINER dos esquemas da aplicação.
--
-- lock_timeout curto: CREATE TABLE/TRIGGER pegam trava rápida; com fila de bloqueio, falha rápido.
-- Reversão manual: scripts/down/20261203000450_f3_saude_integracoes.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3f1_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_SAUDE_INTEGRACOES_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.companies') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'dz23_scheduler') THEN
    RAISE EXCEPTION 'DZ23_F3_SAUDE_INTEGRACOES_DEPENDENCY_MISSING:%', 'empresas e papel dz23_scheduler'
      USING HINT = 'As migrações até a 20261203000400 precisam estar aplicadas.';
  END IF;
END
$f3f1_role$;

-- 1. Tabela ------------------------------------------------------------------------------------------

CREATE TABLE public.provider_health_checks (
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    provider_id text NOT NULL,
    status text NOT NULL,
    checked_at timestamp with time zone NOT NULL,
    latency_ms integer,
    message text NOT NULL,
    last_success_at timestamp with time zone,
    consecutive_failures integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT provider_health_checks_pkey PRIMARY KEY (tenant_id, company_id, provider_id),
    CONSTRAINT provider_health_checks_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT provider_health_checks_provider_check CHECK (pg_catalog.char_length(provider_id) <= 80 AND provider_id ~ '^(worker:)?[a-z0-9]+(-[a-z0-9]+)*$'::text),
    CONSTRAINT provider_health_checks_status_check CHECK (status = ANY (ARRAY['ok'::text, 'degradado'::text, 'falha'::text, 'nao_configurado'::text])),
    CONSTRAINT provider_health_checks_latency_check CHECK ((latency_ms IS NULL) OR (latency_ms BETWEEN 0 AND 600000)),
    CONSTRAINT provider_health_checks_message_check CHECK (pg_catalog.btrim(message) <> '' AND pg_catalog.char_length(message) <= 500),
    CONSTRAINT provider_health_checks_failures_check CHECK (consecutive_failures >= 0 AND consecutive_failures <= 1000000),
    CONSTRAINT provider_health_checks_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200 AND pg_catalog.char_length(COALESCE(updated_by, '')) <= 200)
);

-- 2. Gatilho: updated_at pelo banco; chave e autoria de criação não mudam. ------------------------------

CREATE FUNCTION dz23_private.provider_health_checks_touch() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog
AS $touch$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.provider_id IS DISTINCT FROM OLD.provider_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'DZ23_F3_SAUDE_INTEGRACOES_IMMUTABLE' USING ERRCODE = '42501';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$touch$;
ALTER FUNCTION dz23_private.provider_health_checks_touch() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.provider_health_checks_touch() FROM PUBLIC;

CREATE TRIGGER trg_provider_health_checks_touch BEFORE UPDATE ON public.provider_health_checks
  FOR EACH ROW EXECUTE FUNCTION dz23_private.provider_health_checks_touch();

-- 3. RLS e privilégios -------------------------------------------------------------------------------

ALTER TABLE public.provider_health_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.provider_health_checks FORCE ROW LEVEL SECURITY;
CREATE POLICY provider_health_checks_app_select ON public.provider_health_checks FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY provider_health_checks_app_insert ON public.provider_health_checks FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY provider_health_checks_app_update ON public.provider_health_checks FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY provider_health_checks_migrator ON public.provider_health_checks TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Privilégio mínimo: desfaz o ALTER DEFAULT PRIVILEGES do ambiente antes do GRANT.
REVOKE ALL ON TABLE public.provider_health_checks FROM PUBLIC;
REVOKE ALL ON TABLE public.provider_health_checks FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.provider_health_checks TO dz23_app;
GRANT UPDATE (status, checked_at, latency_ms, message, last_success_at, consecutive_failures, updated_by) ON TABLE public.provider_health_checks TO dz23_app;

-- 4. Saúde das rotinas do worker (papel do agendador, sem sessão de empresa) ---------------------------

CREATE FUNCTION dz23_private.f3_record_finance_worker_health(p_tenant_id text, p_company_id text, p_job text, p_ok boolean, p_checked_at timestamp with time zone) RETURNS void
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog
AS $worker_health$
BEGIN
  IF p_job IS NULL OR pg_catalog.char_length(p_job) > 60 OR p_job !~ '^[a-z0-9]+(-[a-z0-9]+)*$' THEN
    RAISE EXCEPTION 'DZ23_F3_WORKER_HEALTH_JOB_INVALID' USING ERRCODE = '22023';
  END IF;
  IF p_ok IS NULL OR p_checked_at IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_WORKER_HEALTH_INVALID' USING ERRCODE = '22023';
  END IF;
  -- Conferência em tempo de execução (não é trava de migração): a empresa é do inquilino informado.
  PERFORM 1 FROM public.companies AS company
   WHERE company.tenant_id = p_tenant_id AND company.id::text = p_company_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'DZ23_F3_WORKER_HEALTH_COMPANY_UNKNOWN' USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.provider_health_checks AS health
    (tenant_id, company_id, provider_id, status, checked_at, latency_ms, message, last_success_at, consecutive_failures, created_by, updated_by)
  VALUES (
    p_tenant_id, p_company_id, 'worker:' || p_job, 'ok', p_checked_at, NULL,
    CASE WHEN p_ok THEN 'A rotina rodou sem falha.' ELSE 'A rotina falhou 1 vez; tenta de novo na próxima rodada.' END,
    CASE WHEN p_ok THEN p_checked_at END,
    CASE WHEN p_ok THEN 0 ELSE 1 END,
    'sistema:worker-financeiro', 'sistema:worker-financeiro')
  ON CONFLICT (tenant_id, company_id, provider_id) DO UPDATE SET
    status = CASE WHEN p_ok OR health.consecutive_failures + 1 < 3 THEN 'ok' ELSE 'degradado' END,
    checked_at = EXCLUDED.checked_at,
    latency_ms = NULL,
    message = CASE WHEN p_ok THEN 'A rotina rodou sem falha.'
                   ELSE pg_catalog.format('A rotina falhou %s vez(es) seguidas.', health.consecutive_failures + 1) END,
    last_success_at = CASE WHEN p_ok THEN EXCLUDED.checked_at ELSE health.last_success_at END,
    consecutive_failures = CASE WHEN p_ok THEN 0 ELSE health.consecutive_failures + 1 END,
    updated_by = 'sistema:worker-financeiro'
  WHERE health.checked_at <= EXCLUDED.checked_at;
END;
$worker_health$;
ALTER FUNCTION dz23_private.f3_record_finance_worker_health(text, text, text, boolean, timestamp with time zone) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f3_record_finance_worker_health(text, text, text, boolean, timestamp with time zone) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.f3_record_finance_worker_health(text, text, text, boolean, timestamp with time zone) TO dz23_scheduler;

-- 5. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ---------------------------------
DO $f3f1_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_scheduler oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_scheduler');
  v_policies text[] := ARRAY['provider_health_checks_app_select', 'provider_health_checks_app_insert', 'provider_health_checks_app_update', 'provider_health_checks_migrator'];
  v_role text;
  v_column text;
  v_function regprocedure;
  v_name text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class AS c
     WHERE c.oid = 'public.provider_health_checks'::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
    RAISE EXCEPTION 'DZ23_F3_SAUDE_INTEGRACOES_RLS_MISSING';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p
       WHERE p.polrelid = 'public.provider_health_checks'::pg_catalog.regclass AND p.polname = ANY (v_policies)) <> 4
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS p
                 WHERE p.polrelid = 'public.provider_health_checks'::pg_catalog.regclass AND NOT (p.polname = ANY (v_policies))) THEN
    RAISE EXCEPTION 'DZ23_F3_SAUDE_INTEGRACOES_POLICY_MISSING';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_table_privilege(v_role, 'public.provider_health_checks', 'DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR (v_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(v_role, 'public.provider_health_checks', 'SELECT,INSERT,UPDATE')) THEN
      RAISE EXCEPTION 'DZ23_F3_SAUDE_INTEGRACOES_PRIVILEGE:%', v_role;
    END IF;
  END LOOP;
  FOREACH v_column IN ARRAY ARRAY['tenant_id', 'company_id', 'provider_id', 'created_at', 'created_by', 'updated_at'] LOOP
    IF pg_catalog.has_column_privilege('dz23_app', 'public.provider_health_checks', v_column, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F3_SAUDE_INTEGRACOES_PRIVILEGE:dz23_app:%', v_column;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.provider_health_checks', 'SELECT')
     OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.provider_health_checks', 'INSERT')
     OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.provider_health_checks', 'status', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F3_SAUDE_INTEGRACOES_PRIVILEGE:dz23_app:acesso';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t
                  WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
                    AND t.tgrelid = 'public.provider_health_checks'::pg_catalog.regclass AND t.tgname = 'trg_provider_health_checks_touch') THEN
    RAISE EXCEPTION 'DZ23_F3_SAUDE_INTEGRACOES_TRIGGER_MISSING';
  END IF;

  -- Funções: dono dz23_migrator, search_path fixo e nada para PUBLIC.
  FOREACH v_function IN ARRAY ARRAY[
    'dz23_private.provider_health_checks_touch()',
    'dz23_private.f3_record_finance_worker_health(text, text, text, boolean, timestamp with time zone)'
  ]::pg_catalog.regprocedure[] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function AND p.proowner = v_migrator
         AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
      RAISE EXCEPTION 'DZ23_F3_SAUDE_INTEGRACOES_FUNCTION_UNSAFE:%', v_function;
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function
         AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0))) THEN
      RAISE EXCEPTION 'DZ23_F3_SAUDE_INTEGRACOES_FUNCTION_PRIVILEGE:public:%', v_function;
    END IF;
  END LOOP;
  -- Só a do worker é SECURITY DEFINER, não lê a sessão e só o agendador executa.
  IF NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc AS p
        WHERE p.oid = 'dz23_private.f3_record_finance_worker_health(text, text, text, boolean, timestamp with time zone)'::pg_catalog.regprocedure
          AND p.prosecdef AND pg_catalog.strpos(p.prosrc, 'current_setting') = 0)
     OR EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc AS p
        WHERE p.oid = 'dz23_private.provider_health_checks_touch()'::pg_catalog.regprocedure AND p.prosecdef) THEN
    RAISE EXCEPTION 'DZ23_F3_SAUDE_INTEGRACOES_FUNCTION_UNSAFE:security';
  END IF;
  IF EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc AS p, pg_catalog.aclexplode(p.proacl) AS acl
        WHERE p.oid = 'dz23_private.f3_record_finance_worker_health(text, text, text, boolean, timestamp with time zone)'::pg_catalog.regprocedure
          AND acl.grantee <> v_scheduler AND acl.grantee <> p.proowner)
     OR NOT pg_catalog.has_function_privilege('dz23_scheduler', 'dz23_private.f3_record_finance_worker_health(text, text, text, boolean, timestamp with time zone)', 'EXECUTE')
     OR pg_catalog.has_function_privilege('dz23_app', 'dz23_private.f3_record_finance_worker_health(text, text, text, boolean, timestamp with time zone)', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F3_SAUDE_INTEGRACOES_FUNCTION_PRIVILEGE';
  END IF;

  -- Dono (proowner) de TODA função SECURITY DEFINER dos esquemas da aplicação: dz23_migrator.
  SELECT pg_catalog.format('%I.%I(%s)', n.nspname, p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid))
    INTO v_name
    FROM pg_catalog.pg_proc AS p
    JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
   WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')
     AND p.proowner IS DISTINCT FROM v_migrator
   LIMIT 1;
  IF v_name IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F3_SAUDE_INTEGRACOES_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f3f1_check$;

SET LOCAL search_path TO DEFAULT;
