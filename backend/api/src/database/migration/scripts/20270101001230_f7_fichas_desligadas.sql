-- F7-FIX-K4C (A6): a ficha de ação que a execução pegou dizendo o que não é verdade fica guardada, e vale para todos os processos. Migração para a frente; roda na transação do
-- motor, como dz23_migrator.
--
--   function_card_incidents            uma linha por empresa, ficha e versão da ficha: o que a rota fez que a ficha não disse. A versão é o SHA-256 do que a ficha declara, então
--                                      ficha corrigida volta sozinha. Nenhum dado do pedido fica aqui: só nome de tabela ou de porta.
--   dz23_private.function_card_state   a ficha está desligada para a empresa da transação? `empresa`: aconteceu nela. `todas`: aconteceu em dois ou mais clientes (tenants)
--                                      diferentes, e aí não é um caso isolado. Só diz isso: não conta quem são os outros.
--   dz23_private.function_card_reopen  religar depois de conferir, sem mudar a ficha. Só o dz23_migrator chama; a linha fica, com quem religou e por quê.
--
-- Reversão manual: scripts/down/20270101001230_f7_fichas_desligadas.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f7fixk4c_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_FICHAS_DESLIGADAS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regprocedure('dz23_private.connection_operations_purge(text, text, integer)') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F7_FICHAS_DESLIGADAS_DEPENDENCY_MISSING:%', 'connection_operations_purge';
  END IF;
END
$f7fixk4c_role$;

CREATE TABLE public.function_card_incidents (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    function_key text NOT NULL,
    card_fingerprint text NOT NULL,
    problem text NOT NULL,
    detail text NOT NULL,
    operation_id uuid,
    occurred_at timestamp with time zone DEFAULT pg_catalog.clock_timestamp() NOT NULL,
    resolved_at timestamp with time zone,
    resolved_by text,
    resolution text,
    CONSTRAINT function_card_incidents_pkey PRIMARY KEY (id),
    CONSTRAINT function_card_incidents_key_check CHECK (function_key ~ '^[a-z][a-z_]*\.[a-z][a-z0-9_]*$'::text),
    CONSTRAINT function_card_incidents_fingerprint_check CHECK (card_fingerprint ~ '^[0-9a-f]{64}$'::text),
    CONSTRAINT function_card_incidents_problem_check CHECK (problem = ANY (ARRAY['registros'::text, 'etapas'::text, 'terceiro'::text])),
    CONSTRAINT function_card_incidents_detail_check CHECK (pg_catalog.length(detail) BETWEEN 1 AND 500),
    CONSTRAINT function_card_incidents_resolved_check CHECK (
      (resolved_at IS NULL AND resolved_by IS NULL AND resolution IS NULL)
      OR (resolved_at IS NOT NULL AND pg_catalog.length(pg_catalog.btrim(resolved_by)) BETWEEN 1 AND 200 AND pg_catalog.length(pg_catalog.btrim(resolution)) BETWEEN 1 AND 1000
          AND resolved_by IS NOT NULL AND resolution IS NOT NULL))
);
CREATE UNIQUE INDEX uq_function_card_incidents_open ON public.function_card_incidents USING btree (function_key, card_fingerprint, tenant_id, company_id) WHERE resolved_at IS NULL;
COMMENT ON TABLE public.function_card_incidents IS 'F7-FIX-K4C: fichas de ação desligadas porque a rota fez o que a ficha não disse. Aberta = desligada na empresa; em dois clientes, desligada para todos.';
COMMENT ON COLUMN public.function_card_incidents.problem IS 'registros: mudou o que não estava na prévia; etapas: gravou em mais de uma vez sem avisar; terceiro: falou com alguém de fora sem avisar.';
COMMENT ON COLUMN public.function_card_incidents.detail IS 'Nome da tabela ou da porta. Nunca dado do pedido.';

-- Os privilégios padrão do esquema dão tudo ao dz23_app em tabela nova: tira antes do mínimo. A aplicação desliga; religar é só do dz23_migrator.
ALTER TABLE public.function_card_incidents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.function_card_incidents FORCE ROW LEVEL SECURITY;
CREATE POLICY function_card_incidents_app_select ON public.function_card_incidents FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY function_card_incidents_app_insert ON public.function_card_incidents FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)) AND (resolved_at IS NULL));
CREATE POLICY function_card_incidents_migrator ON public.function_card_incidents TO dz23_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON TABLE public.function_card_incidents FROM PUBLIC;
REVOKE ALL ON TABLE public.function_card_incidents FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.function_card_incidents TO dz23_app;

CREATE FUNCTION dz23_private.function_card_state(p_function_key text, p_card_fingerprint text) RETURNS text
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $state$
DECLARE
  v_tenant text := NULLIF(pg_catalog.current_setting('dz23.tenant_id', true), '');
  v_company text := NULLIF(pg_catalog.current_setting('dz23.company_id', true), '');
BEGIN
  IF v_tenant IS NULL OR v_company IS NULL THEN
    RAISE EXCEPTION 'FUNCTION_CARD_STATE_SCOPE_MISSING' USING ERRCODE = '42501', DETAIL = 'A pergunta só vale para a empresa da transação.';
  END IF;
  IF (SELECT pg_catalog.count(DISTINCT incident.tenant_id) FROM public.function_card_incidents AS incident
       WHERE incident.function_key = p_function_key AND incident.card_fingerprint = p_card_fingerprint AND incident.resolved_at IS NULL) >= 2 THEN
    RETURN 'todas';
  END IF;
  IF EXISTS (SELECT 1 FROM public.function_card_incidents AS incident
       WHERE incident.function_key = p_function_key AND incident.card_fingerprint = p_card_fingerprint AND incident.resolved_at IS NULL
         AND incident.tenant_id = v_tenant AND incident.company_id = v_company) THEN
    RETURN 'empresa';
  END IF;
  RETURN NULL;
END;
$state$;
ALTER FUNCTION dz23_private.function_card_state(text, text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.function_card_state(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION dz23_private.function_card_state(text, text) FROM dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT EXECUTE ON FUNCTION dz23_private.function_card_state(text, text) TO dz23_app;

CREATE FUNCTION dz23_private.function_card_reopen(p_function_key text, p_resolved_by text, p_resolution text) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $reopen$
DECLARE
  v_count integer;
BEGIN
  UPDATE public.function_card_incidents SET resolved_at = pg_catalog.clock_timestamp(), resolved_by = COALESCE(p_resolved_by, ''), resolution = COALESCE(p_resolution, '')
   WHERE function_key = p_function_key AND resolved_at IS NULL;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$reopen$;
ALTER FUNCTION dz23_private.function_card_reopen(text, text, text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.function_card_reopen(text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION dz23_private.function_card_reopen(text, text, text) FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;

-- Conferência final: qualquer desvio desfaz a migração inteira.
DO $f7fixk4c_check$
DECLARE
  v_owner oid := (SELECT r.oid FROM pg_catalog.pg_roles AS r WHERE r.rolname = 'dz23_migrator');
  v_app oid := (SELECT r.oid FROM pg_catalog.pg_roles AS r WHERE r.rolname = 'dz23_app');
  v_name text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c WHERE c.oid = 'public.function_card_incidents'::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
    RAISE EXCEPTION 'DZ23_F7_FICHAS_DESLIGADAS_RLS_MISSING:%', 'function_card_incidents';
  END IF;
  IF pg_catalog.has_any_column_privilege('dz23_app', 'public.function_card_incidents', 'UPDATE') OR pg_catalog.has_table_privilege('dz23_app', 'public.function_card_incidents', 'DELETE')
     OR pg_catalog.has_table_privilege('dz23_app', 'public.function_card_incidents', 'TRUNCATE') THEN
    RAISE EXCEPTION 'DZ23_F7_FICHAS_DESLIGADAS_PRIVILEGE:%', 'dz23_app';
  END IF;
  FOREACH v_name IN ARRAY ARRAY['dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_table_privilege(v_name, 'public.function_card_incidents', 'SELECT') OR pg_catalog.has_table_privilege(v_name, 'public.function_card_incidents', 'INSERT')
       OR pg_catalog.has_table_privilege(v_name, 'public.function_card_incidents', 'UPDATE') OR pg_catalog.has_table_privilege(v_name, 'public.function_card_incidents', 'DELETE') THEN
      RAISE EXCEPTION 'DZ23_F7_FICHAS_DESLIGADAS_PRIVILEGE:%', v_name;
    END IF;
  END LOOP;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_proc AS p
       WHERE p.oid IN ('dz23_private.function_card_state(text, text)'::pg_catalog.regprocedure, 'dz23_private.function_card_reopen(text, text, text)'::pg_catalog.regprocedure)
         AND p.proowner = v_owner AND p.prosecdef AND p.proconfig = ARRAY['search_path=pg_catalog'] AND p.proacl IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee NOT IN (v_owner, v_app))) <> 2 THEN
    RAISE EXCEPTION 'DZ23_F7_FICHAS_DESLIGADAS_FUNCTION_UNSAFE';
  END IF;
  IF NOT pg_catalog.has_function_privilege('dz23_app', 'dz23_private.function_card_state(text, text)', 'EXECUTE')
     OR pg_catalog.has_function_privilege('dz23_app', 'dz23_private.function_card_reopen(text, text, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F7_FICHAS_DESLIGADAS_PRIVILEGE:%', 'execute';
  END IF;
END
$f7fixk4c_check$;

SET LOCAL search_path TO DEFAULT;
