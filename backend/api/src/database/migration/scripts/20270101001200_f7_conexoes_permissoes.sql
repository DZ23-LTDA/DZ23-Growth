-- F7-K2 (REQ-F7-032, 050 e 075; ADR-0012; R-F7-71, 76 e 79): o que cada conexão pode. Roda na transação do motor, como dz23_migrator.
--
--   connection_company_settings   uma linha por empresa: assistentes de IA ligados (nasce desligado) e o limite do dia somado de todas as
--                                 conexões. A reserva de valor trava esta linha primeiro: é ela que soma as instâncias.
--   connection_permissions        uma linha por conexão (a autorização do aplicativo ou a chave de API; o id é o mesmo): pares grupo.area
--                                 ligados, versão do catálogo autorizada, limites e pausa. Conexão antiga não ganha linha: sem linha, o
--                                 catálogo fica fechado para ela, e o que ela já podia continua igual.
--   connection_daily_usage        uma linha por operação reservada, com o dia no fuso da empresa. O gasto do dia é a soma destas linhas (não
--                                 há contador à parte para divergir). Devolvida não conta; incerta conta. O dz23_app não apaga.
--
-- Travas: cria tabela nova; a unicidade (tenant_id, company_id, id) em developer_api_keys toma trava forte e curta numa tabela pequena, e é
-- ela que deixa a chave estrangeira conferir que a chave é da mesma empresa.
-- Reversão manual: scripts/down/20270101001200_f7_conexoes_permissoes.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f7k2_role$
DECLARE
  v_name text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_CONEXOES_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH v_name IN ARRAY ARRAY['oauth_grants', 'developer_api_keys', 'agent_tool_kill_switches'] LOOP
    IF pg_catalog.to_regclass('public.' || v_name) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F7_CONEXOES_DEPENDENCY_MISSING:%', v_name;
    END IF;
  END LOOP;
END
$f7k2_role$;

ALTER TABLE public.developer_api_keys ADD CONSTRAINT developer_api_keys_tenant_company_id_key UNIQUE (tenant_id, company_id, id);

CREATE TABLE public.connection_company_settings (
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    mcp_enabled boolean DEFAULT false NOT NULL,
    day_cents bigint DEFAULT 5000000 NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    -- Nulo: ninguém mexeu, valem os padrões.
    updated_by text,
    CONSTRAINT connection_company_settings_pkey PRIMARY KEY (tenant_id, company_id),
    CONSTRAINT connection_company_settings_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT connection_company_settings_day_check CHECK (day_cents BETWEEN 0 AND 100000000000),
    CONSTRAINT connection_company_settings_author_check CHECK (updated_by IS NULL OR (pg_catalog.btrim(updated_by) <> ''::text AND pg_catalog.char_length(updated_by) <= 200))
);
COMMENT ON TABLE public.connection_company_settings IS 'F7-K2: assistentes de IA por empresa e o limite do dia somado de todas as conexões. A reserva trava esta linha.';

CREATE TABLE public.connection_permissions (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    grant_id uuid,
    api_key_id uuid,
    owner_id text NOT NULL,
    allowed text[] DEFAULT ARRAY[]::text[] NOT NULL,
    catalog_version integer NOT NULL,
    per_action_cents bigint DEFAULT 500000 NOT NULL,
    per_day_cents bigint DEFAULT 2000000 NOT NULL,
    invoices_per_day integer DEFAULT 50 NOT NULL,
    messages_per_day integer DEFAULT 100 NOT NULL,
    deletions_per_day integer DEFAULT 20 NOT NULL,
    bulk_items integer DEFAULT 20 NOT NULL,
    paused_at timestamp with time zone,
    paused_by text,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_by text NOT NULL,
    CONSTRAINT connection_permissions_pkey PRIMARY KEY (id),
    CONSTRAINT connection_permissions_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT connection_permissions_grant_fkey FOREIGN KEY (tenant_id, company_id, grant_id) REFERENCES public.oauth_grants(tenant_id, company_id, id),
    CONSTRAINT connection_permissions_api_key_fkey FOREIGN KEY (tenant_id, company_id, api_key_id) REFERENCES public.developer_api_keys(tenant_id, company_id, id),
    CONSTRAINT connection_permissions_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    -- É uma autorização OU uma chave, e o id é o dela.
    CONSTRAINT connection_permissions_origin_check CHECK ((grant_id IS NULL) <> (api_key_id IS NULL) AND id = COALESCE(grant_id, api_key_id)),
    CONSTRAINT connection_permissions_allowed_check CHECK (pg_catalog.cardinality(allowed) <= 200 AND pg_catalog.array_position(allowed, NULL::text) IS NULL
      AND pg_catalog.array_to_string(allowed, ','::text) ~ '^((consultar|cadastrar|vender_cobrar|fiscal|financeiro|mensagens|configuracoes)\.[a-z_]{2,30}(,(consultar|cadastrar|vender_cobrar|fiscal|financeiro|mensagens|configuracoes)\.[a-z_]{2,30})*)?$'::text),
    CONSTRAINT connection_permissions_version_check CHECK (catalog_version >= 1),
    CONSTRAINT connection_permissions_limits_check CHECK (per_action_cents BETWEEN 0 AND 100000000000 AND per_day_cents BETWEEN 0 AND 100000000000
      AND invoices_per_day BETWEEN 0 AND 100000 AND messages_per_day BETWEEN 0 AND 100000 AND deletions_per_day BETWEEN 0 AND 100000 AND bulk_items BETWEEN 1 AND 1000),
    CONSTRAINT connection_permissions_pause_check CHECK ((paused_at IS NULL) = (paused_by IS NULL)),
    CONSTRAINT connection_permissions_author_check CHECK (pg_catalog.btrim(owner_id) <> ''::text AND pg_catalog.char_length(owner_id) <= 200
      AND pg_catalog.btrim(created_by) <> ''::text AND pg_catalog.char_length(created_by) <= 200 AND pg_catalog.btrim(updated_by) <> ''::text AND pg_catalog.char_length(updated_by) <= 200)
);
COMMENT ON TABLE public.connection_permissions IS 'F7-K2: o que cada conexão (aplicativo ou chave) pode no catálogo de funções. Sem linha = catálogo fechado.';
COMMENT ON COLUMN public.connection_permissions.owner_id IS 'Quem ligou as funções. Se a chave trocar de responsável, o que o anterior ligou deixa de valer.';

CREATE TABLE public.connection_daily_usage (
    operation_id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    connection_id uuid NOT NULL,
    business_date date NOT NULL,
    function_key text NOT NULL,
    amount_cents bigint NOT NULL,
    invoices integer NOT NULL,
    messages integer NOT NULL,
    deletions integer NOT NULL,
    items integer NOT NULL,
    status text DEFAULT 'reservada'::text NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    settled_at timestamp with time zone,
    CONSTRAINT connection_daily_usage_pkey PRIMARY KEY (tenant_id, company_id, operation_id),
    CONSTRAINT connection_daily_usage_connection_fkey FOREIGN KEY (tenant_id, company_id, connection_id) REFERENCES public.connection_permissions(tenant_id, company_id, id),
    CONSTRAINT connection_daily_usage_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT connection_daily_usage_function_check CHECK (function_key ~ '^[a-z][a-z_]*\.[a-z][a-z0-9_]*$'::text AND pg_catalog.char_length(function_key) <= 200),
    CONSTRAINT connection_daily_usage_amount_check CHECK (amount_cents BETWEEN 0 AND 100000000000 AND invoices >= 0 AND messages >= 0 AND deletions >= 0 AND items >= 1),
    CONSTRAINT connection_daily_usage_status_check CHECK (status = ANY (ARRAY['reservada'::text, 'concluida'::text, 'incerta'::text, 'devolvida'::text])),
    CONSTRAINT connection_daily_usage_settled_check CHECK ((status = 'reservada'::text) = (settled_at IS NULL))
);
COMMENT ON TABLE public.connection_daily_usage IS 'F7-K2: reserva de valor e quantidade por operação. A soma do dia, sem as devolvidas, é o gasto.';
CREATE INDEX idx_connection_daily_usage_day ON public.connection_daily_usage USING btree (tenant_id, company_id, business_date, connection_id);

CREATE FUNCTION dz23_private.connection_daily_usage_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'reservada' THEN
      RAISE EXCEPTION 'CONNECTION_USAGE_START_INVALID' USING ERRCODE = '23514', DETAIL = 'A operação começa reservada.';
    END IF;
    RETURN NEW;
  END IF;
  -- Incerta ainda pode ser esclarecida. Concluída e devolvida são finais: estorno não devolve limite.
  IF NOT (
    (OLD.status = 'reservada' AND NEW.status IN ('concluida', 'incerta', 'devolvida'))
    OR (OLD.status = 'incerta' AND NEW.status IN ('concluida', 'devolvida'))
  ) THEN
    RAISE EXCEPTION 'CONNECTION_USAGE_TRANSITION_INVALID' USING ERRCODE = '23514', DETAIL = 'Operação encerrada não muda.';
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.connection_daily_usage_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.connection_daily_usage_guard() FROM PUBLIC;
CREATE TRIGGER trg_connection_daily_usage_guard BEFORE INSERT OR UPDATE ON public.connection_daily_usage
  FOR EACH ROW EXECUTE FUNCTION dz23_private.connection_daily_usage_guard();

-- Os privilégios padrão do esquema dão tudo ao dz23_app em tabela nova: tira antes do mínimo.
ALTER TABLE public.connection_company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.connection_company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY connection_company_settings_app_select ON public.connection_company_settings FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY connection_company_settings_app_insert ON public.connection_company_settings FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY connection_company_settings_app_update ON public.connection_company_settings FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY connection_company_settings_migrator ON public.connection_company_settings TO dz23_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON TABLE public.connection_company_settings FROM PUBLIC;
REVOKE ALL ON TABLE public.connection_company_settings FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.connection_company_settings TO dz23_app;
GRANT UPDATE (mcp_enabled, day_cents, updated_at, updated_by) ON TABLE public.connection_company_settings TO dz23_app;

ALTER TABLE public.connection_permissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.connection_permissions FORCE ROW LEVEL SECURITY;
CREATE POLICY connection_permissions_app_select ON public.connection_permissions FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY connection_permissions_app_insert ON public.connection_permissions FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY connection_permissions_app_update ON public.connection_permissions FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY connection_permissions_migrator ON public.connection_permissions TO dz23_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON TABLE public.connection_permissions FROM PUBLIC;
REVOKE ALL ON TABLE public.connection_permissions FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.connection_permissions TO dz23_app;
GRANT UPDATE (owner_id, allowed, catalog_version, per_action_cents, per_day_cents, invoices_per_day, messages_per_day, deletions_per_day, bulk_items, paused_at, paused_by, updated_at, updated_by)
  ON TABLE public.connection_permissions TO dz23_app;

ALTER TABLE public.connection_daily_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.connection_daily_usage FORCE ROW LEVEL SECURITY;
CREATE POLICY connection_daily_usage_app_select ON public.connection_daily_usage FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY connection_daily_usage_app_insert ON public.connection_daily_usage FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY connection_daily_usage_app_update ON public.connection_daily_usage FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY connection_daily_usage_migrator ON public.connection_daily_usage TO dz23_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON TABLE public.connection_daily_usage FROM PUBLIC;
REVOKE ALL ON TABLE public.connection_daily_usage FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.connection_daily_usage TO dz23_app;
GRANT UPDATE (status, settled_at) ON TABLE public.connection_daily_usage TO dz23_app;

-- Conferência final: qualquer desvio desfaz a migração inteira.
DO $f7k2_check$
DECLARE
  v_table text;
  v_name text;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['connection_company_settings', 'connection_permissions', 'connection_daily_usage'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c WHERE c.oid = pg_catalog.to_regclass('public.' || v_table) AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F7_CONEXOES_RLS_MISSING:%', v_table;
    END IF;
    FOREACH v_name IN ARRAY ARRAY['UPDATE', 'DELETE', 'TRUNCATE'] LOOP
      IF pg_catalog.has_table_privilege('dz23_app', 'public.' || v_table, v_name) THEN
        RAISE EXCEPTION 'DZ23_F7_CONEXOES_PRIVILEGE:%:%', v_table, v_name;
      END IF;
    END LOOP;
    FOREACH v_name IN ARRAY ARRAY['tenant_id', 'company_id', 'created_at'] LOOP
      IF pg_catalog.has_column_privilege('dz23_app', 'public.' || v_table, v_name, 'UPDATE') THEN
        RAISE EXCEPTION 'DZ23_F7_CONEXOES_PRIVILEGE:%:%:UPDATE', v_table, v_name;
      END IF;
    END LOOP;
    FOREACH v_name IN ARRAY ARRAY['dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(v_name, 'public.' || v_table, 'SELECT')
        OR pg_catalog.has_table_privilege(v_name, 'public.' || v_table, 'INSERT')
        OR pg_catalog.has_table_privilege(v_name, 'public.' || v_table, 'UPDATE')
        OR pg_catalog.has_table_privilege(v_name, 'public.' || v_table, 'DELETE') THEN
        RAISE EXCEPTION 'DZ23_F7_CONEXOES_PRIVILEGE:%:%', v_table, v_name;
      END IF;
    END LOOP;
  END LOOP;
  -- Valor, dia e conexão da reserva nunca mudam depois de gravados.
  FOREACH v_name IN ARRAY ARRAY['operation_id', 'connection_id', 'business_date', 'function_key', 'amount_cents', 'invoices', 'messages', 'deletions', 'items'] LOOP
    IF pg_catalog.has_column_privilege('dz23_app', 'public.connection_daily_usage', v_name, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F7_CONEXOES_PRIVILEGE:connection_daily_usage:%:UPDATE', v_name;
    END IF;
  END LOOP;
  FOREACH v_name IN ARRAY ARRAY['id', 'grant_id', 'api_key_id', 'created_by'] LOOP
    IF pg_catalog.has_column_privilege('dz23_app', 'public.connection_permissions', v_name, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F7_CONEXOES_PRIVILEGE:connection_permissions:%:UPDATE', v_name;
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t WHERE t.tgrelid = 'public.connection_daily_usage'::pg_catalog.regclass AND NOT t.tgisinternal AND t.tgenabled <> 'D'
       AND t.tgname = 'trg_connection_daily_usage_guard') THEN
    RAISE EXCEPTION 'DZ23_F7_CONEXOES_TRIGGER_MISSING';
  END IF;
END
$f7k2_check$;

SET LOCAL search_path TO DEFAULT;
