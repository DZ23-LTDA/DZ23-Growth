-- F7-B5 (REQ-F7-036, 037, 065 e 072; R-F7-12 e R-F7-39): webhooks de saída com eventos reais. Migração para a frente; roda na transação
-- do motor, como dz23_migrator. Só cria. Não muda nem apaga linha.
--
--   webhook_endpoints      o andamento de cada destino (falhas seguidas, pausa). O cadastro (endereço, tipos, segredo cifrado) continua em
--                          workspace_records, com o mesmo id: não há segunda cópia do segredo.
--   webhook_outbound_events  o fato: tipo, id do registro e horário. Um por origem (linha da trilha ou movimento de estoque).
--   webhook_deliveries     uma por evento e destino, com tentativas, próxima hora e a vez de quem está enviando.
--   webhook_capture_state  de quando em diante a leitura da origem recomeça, e as transações que estavam abertas na última marca.
--   dz23_private.webhook_worker_companies()  ids das empresas com destino, para o processo integrations não varrer todas.
--   dz23_private.webhook_purge(...)          limpeza por prazo (piso de 7 dias aqui): o dz23_app não tem DELETE.
--
-- (O nome webhook_events já é dos avisos recebidos da Stripe.)
-- Nenhuma tabela guarda conteúdo, valor, dado pessoal, endereço do destino nem segredo. Os dois índices em
-- tabelas que já existem (workspace_records e inventory_stock_movements) são parciais, mas a criação trava a escrita da tabela enquanto
-- a lê: rodar fora do pico.
-- Reversão manual: scripts/down/20270101000600_f7_webhooks_saida.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f7b5_role$
DECLARE
  v_table text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_WEBHOOKS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH v_table IN ARRAY ARRAY['workspace_records', 'audit_trail', 'inventory_stock_movements', 'inventory_item_stock', 'fin_documents', 'fin_settlements', 'fin_installments', 'parties'] LOOP
    IF pg_catalog.to_regclass('public.' || v_table) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F7_WEBHOOKS_DEPENDENCY_MISSING:%', v_table;
    END IF;
  END LOOP;
END
$f7b5_role$;

CREATE TABLE public.webhook_endpoints (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    status text DEFAULT 'ativo'::text NOT NULL,
    imported_at timestamp with time zone NOT NULL,
    consecutive_failures integer DEFAULT 0 NOT NULL,
    failing_since timestamp with time zone,
    last_success_at timestamp with time zone,
    last_claimed_at timestamp with time zone,
    paused_at timestamp with time zone,
    pause_code text,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT webhook_endpoints_pkey PRIMARY KEY (id),
    CONSTRAINT webhook_endpoints_scope_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT webhook_endpoints_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT webhook_endpoints_status_check CHECK (status = ANY (ARRAY['ativo'::text, 'pausado'::text, 'desativado'::text])),
    CONSTRAINT webhook_endpoints_failures_check CHECK (consecutive_failures >= 0 AND (consecutive_failures = 0) = (failing_since IS NULL)),
    CONSTRAINT webhook_endpoints_pause_check CHECK ((status = 'pausado'::text) = (paused_at IS NOT NULL) AND (paused_at IS NULL) = (pause_code IS NULL)),
    CONSTRAINT webhook_endpoints_code_check CHECK (pause_code IS NULL OR pause_code ~ '^[A-Z][A-Z0-9_]{0,99}$'::text)
);
COMMENT ON TABLE public.webhook_endpoints IS 'F7-B5: andamento do destino de webhook. O id é o do cadastro em workspace_records (developer_webhook), onde ficam endereço e segredo cifrado.';

CREATE TABLE public.webhook_outbound_events (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    source_kind text NOT NULL,
    source_id text NOT NULL,
    type text NOT NULL,
    area text NOT NULL,
    record_id text NOT NULL,
    occurred_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT webhook_outbound_events_pkey PRIMARY KEY (id),
    CONSTRAINT webhook_outbound_events_scope_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT webhook_outbound_events_source_key UNIQUE (tenant_id, company_id, source_kind, source_id),
    CONSTRAINT webhook_outbound_events_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT webhook_outbound_events_source_check CHECK (source_kind = ANY (ARRAY['trilha'::text, 'estoque'::text]) AND pg_catalog.char_length(source_id) BETWEEN 1 AND 100),
    CONSTRAINT webhook_outbound_events_type_check CHECK (type = ANY (ARRAY['contact.created'::text, 'contact.updated'::text, 'sale.confirmed'::text, 'sale.cancelled'::text, 'title.created'::text, 'title.paid'::text, 'title.reversed'::text, 'fiscal_document.authorized'::text, 'fiscal_document.rejected'::text, 'fiscal_document.cancelled'::text, 'stock.low'::text, 'service_order.completed'::text])),
    CONSTRAINT webhook_outbound_events_area_check CHECK (area ~ '^[a-z_]{1,40}$'::text),
    CONSTRAINT webhook_outbound_events_record_check CHECK (pg_catalog.char_length(record_id) BETWEEN 1 AND 200)
);
COMMENT ON TABLE public.webhook_outbound_events IS 'F7-B5: um fato do sistema que saiu para algum destino. Sem conteúdo: quem recebe busca o registro na API.';
CREATE INDEX idx_webhook_outbound_events_retention ON public.webhook_outbound_events USING btree (tenant_id, company_id, occurred_at);

CREATE TABLE public.webhook_deliveries (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    event_id uuid NOT NULL,
    endpoint_id uuid NOT NULL,
    event_name text NOT NULL,
    state text DEFAULT 'pendente'::text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    next_attempt_at timestamp with time zone,
    lease_token uuid,
    lease_until timestamp with time zone,
    last_status integer,
    last_error_code text,
    delivered_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT webhook_deliveries_pkey PRIMARY KEY (id),
    CONSTRAINT webhook_deliveries_event_endpoint_key UNIQUE (tenant_id, company_id, event_id, endpoint_id),
    CONSTRAINT webhook_deliveries_event_fkey FOREIGN KEY (tenant_id, company_id, event_id) REFERENCES public.webhook_outbound_events (tenant_id, company_id, id),
    CONSTRAINT webhook_deliveries_endpoint_fkey FOREIGN KEY (tenant_id, company_id, endpoint_id) REFERENCES public.webhook_endpoints (tenant_id, company_id, id),
    CONSTRAINT webhook_deliveries_name_check CHECK (event_name ~ '^[a-z_]+(\.[a-z_]+)+$'::text AND pg_catalog.char_length(event_name) <= 80),
    CONSTRAINT webhook_deliveries_state_check CHECK (state = ANY (ARRAY['pendente'::text, 'enviando'::text, 'entregue'::text, 'nao_entregue'::text, 'cancelada'::text])),
    CONSTRAINT webhook_deliveries_attempts_check CHECK (attempts BETWEEN 0 AND 7),
    CONSTRAINT webhook_deliveries_turn_check CHECK ((state = 'enviando'::text) = (lease_token IS NOT NULL) AND (lease_token IS NULL) = (lease_until IS NULL)),
    CONSTRAINT webhook_deliveries_next_check CHECK ((state = 'pendente'::text) = (next_attempt_at IS NOT NULL)),
    CONSTRAINT webhook_deliveries_done_check CHECK ((state = 'entregue'::text) = (delivered_at IS NOT NULL)),
    CONSTRAINT webhook_deliveries_status_check CHECK (last_status IS NULL OR last_status BETWEEN 0 AND 999),
    CONSTRAINT webhook_deliveries_code_check CHECK (last_error_code IS NULL OR last_error_code ~ '^[A-Z][A-Z0-9_]{0,99}$'::text)
);
COMMENT ON TABLE public.webhook_deliveries IS 'F7-B5: entrega de um evento a um destino. O id vai no cabeçalho x-dz23-delivery-id e não muda entre tentativas. A resposta do destino não é guardada, só o código.';
CREATE INDEX idx_webhook_deliveries_open ON public.webhook_deliveries USING btree (tenant_id, company_id, endpoint_id, created_at) WHERE (state = ANY (ARRAY['pendente'::text, 'enviando'::text]));
CREATE INDEX idx_webhook_deliveries_recent ON public.webhook_deliveries USING btree (tenant_id, company_id, updated_at);

CREATE TABLE public.webhook_capture_state (
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    low_water timestamp with time zone NOT NULL,
    mark_at timestamp with time zone,
    mark_transactions text[],
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT webhook_capture_state_pkey PRIMARY KEY (tenant_id, company_id),
    CONSTRAINT webhook_capture_state_mark_check CHECK ((mark_at IS NULL) = (mark_transactions IS NULL))
);
COMMENT ON TABLE public.webhook_capture_state IS 'F7-B5: início da janela relida a cada rodada. Só anda até a marca quando todas as transações abertas naquela marca terminaram.';

CREATE INDEX idx_workspace_records_webhooks ON public.workspace_records USING btree (tenant_id, company_id)
  WHERE (resource = 'modules'::text AND (data ->> 'recordType'::text) = 'developer_webhook'::text AND deleted_at IS NULL);
-- A leitura das saídas recentes roda a cada poucos segundos; sem este índice varreria o razão da empresa.
CREATE INDEX idx_inventory_stock_movements_webhooks ON public.inventory_stock_movements USING btree (tenant_id, company_id, created_at)
  WHERE (resulting_stock < previous_stock);

ALTER TABLE public.webhook_endpoints ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.webhook_endpoints FORCE ROW LEVEL SECURITY;
ALTER TABLE public.webhook_outbound_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.webhook_outbound_events FORCE ROW LEVEL SECURITY;
ALTER TABLE public.webhook_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.webhook_deliveries FORCE ROW LEVEL SECURITY;
ALTER TABLE public.webhook_capture_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.webhook_capture_state FORCE ROW LEVEL SECURITY;

CREATE POLICY webhook_endpoints_app_select ON public.webhook_endpoints FOR SELECT TO dz23_app USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY webhook_endpoints_app_insert ON public.webhook_endpoints FOR INSERT TO dz23_app WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY webhook_endpoints_app_update ON public.webhook_endpoints FOR UPDATE TO dz23_app USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))) WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY webhook_endpoints_migrator ON public.webhook_endpoints TO dz23_migrator USING (true) WITH CHECK (true);
CREATE POLICY webhook_outbound_events_app_select ON public.webhook_outbound_events FOR SELECT TO dz23_app USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY webhook_outbound_events_app_insert ON public.webhook_outbound_events FOR INSERT TO dz23_app WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY webhook_outbound_events_migrator ON public.webhook_outbound_events TO dz23_migrator USING (true) WITH CHECK (true);
CREATE POLICY webhook_deliveries_app_select ON public.webhook_deliveries FOR SELECT TO dz23_app USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY webhook_deliveries_app_insert ON public.webhook_deliveries FOR INSERT TO dz23_app WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY webhook_deliveries_app_update ON public.webhook_deliveries FOR UPDATE TO dz23_app USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))) WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY webhook_deliveries_migrator ON public.webhook_deliveries TO dz23_migrator USING (true) WITH CHECK (true);
CREATE POLICY webhook_capture_state_app_select ON public.webhook_capture_state FOR SELECT TO dz23_app USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY webhook_capture_state_app_insert ON public.webhook_capture_state FOR INSERT TO dz23_app WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY webhook_capture_state_app_update ON public.webhook_capture_state FOR UPDATE TO dz23_app USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))) WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY webhook_capture_state_migrator ON public.webhook_capture_state TO dz23_migrator USING (true) WITH CHECK (true);

REVOKE ALL ON TABLE public.webhook_endpoints FROM PUBLIC, dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.webhook_outbound_events FROM PUBLIC, dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.webhook_deliveries FROM PUBLIC, dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.webhook_capture_state FROM PUBLIC, dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.webhook_endpoints TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.webhook_outbound_events TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.webhook_deliveries TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.webhook_capture_state TO dz23_app;
GRANT UPDATE (status, consecutive_failures, failing_since, last_success_at, last_claimed_at, paused_at, pause_code, updated_at) ON TABLE public.webhook_endpoints TO dz23_app;
GRANT UPDATE (state, attempts, next_attempt_at, lease_token, lease_until, last_status, last_error_code, delivered_at, updated_at) ON TABLE public.webhook_deliveries TO dz23_app;
GRANT UPDATE (low_water, mark_at, mark_transactions, updated_at) ON TABLE public.webhook_capture_state TO dz23_app;

-- Empresas com destino cadastrado ou com entrega ainda aberta. Só ids; quem chama é o agendador.
CREATE FUNCTION dz23_private.webhook_worker_companies() RETURNS TABLE(tenant_id text, company_id text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $companies$
  SELECT w.tenant_id, w.company_id FROM public.workspace_records AS w
   WHERE w.resource = 'modules'::text AND (w.data ->> 'recordType'::text) = 'developer_webhook'::text AND w.deleted_at IS NULL
  UNION
  SELECT d.tenant_id, d.company_id FROM public.webhook_deliveries AS d WHERE d.state = ANY (ARRAY['pendente'::text, 'enviando'::text])
$companies$;
ALTER FUNCTION dz23_private.webhook_worker_companies() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.webhook_worker_companies() FROM PUBLIC;
REVOKE ALL ON FUNCTION dz23_private.webhook_worker_companies() FROM dz23_app, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT EXECUTE ON FUNCTION dz23_private.webhook_worker_companies() TO dz23_scheduler;

-- Só a empresa da transação. O evento fica enquanto estiver na janela relida (low_water): apagado antes, nasceria de novo.
CREATE FUNCTION dz23_private.webhook_purge(p_tenant_id text, p_company_id text, p_days integer, p_limit integer) RETURNS TABLE(deliveries integer, events integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $purge$
DECLARE
  v_now timestamp with time zone := pg_catalog.clock_timestamp();
  v_before timestamp with time zone;
BEGIN
  IF p_tenant_id IS NULL OR p_company_id IS NULL
     OR p_tenant_id IS DISTINCT FROM pg_catalog.current_setting('dz23.tenant_id', true)
     OR p_company_id IS DISTINCT FROM pg_catalog.current_setting('dz23.company_id', true) THEN
    RAISE EXCEPTION 'WEBHOOK_PURGE_SCOPE_MISMATCH' USING ERRCODE = '42501', DETAIL = 'A limpeza só vale para a empresa da transação.';
  END IF;
  IF p_days IS NULL OR p_days NOT BETWEEN 7 AND 365 OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 5000 THEN
    RAISE EXCEPTION 'WEBHOOK_PURGE_ARGUMENT_INVALID' USING ERRCODE = '22023';
  END IF;
  v_before := LEAST(v_now - pg_catalog.make_interval(days => p_days),
    (SELECT s.low_water FROM public.webhook_capture_state AS s WHERE s.tenant_id = p_tenant_id AND s.company_id = p_company_id));

  DELETE FROM public.webhook_deliveries AS gone WHERE gone.id IN (
    SELECT d.id FROM public.webhook_deliveries AS d JOIN public.webhook_outbound_events AS e ON e.tenant_id = d.tenant_id AND e.company_id = d.company_id AND e.id = d.event_id
     WHERE d.tenant_id = p_tenant_id AND d.company_id = p_company_id AND d.updated_at < v_before AND e.occurred_at < v_before
       AND (d.lease_until IS NULL OR d.lease_until < v_now)
     ORDER BY d.updated_at LIMIT p_limit FOR UPDATE OF d SKIP LOCKED);
  GET DIAGNOSTICS deliveries = ROW_COUNT;
  DELETE FROM public.webhook_outbound_events AS gone WHERE gone.id IN (
    SELECT e.id FROM public.webhook_outbound_events AS e
     WHERE e.tenant_id = p_tenant_id AND e.company_id = p_company_id AND e.occurred_at < v_before
       AND NOT EXISTS (SELECT 1 FROM public.webhook_deliveries AS d WHERE d.tenant_id = e.tenant_id AND d.company_id = e.company_id AND d.event_id = e.id)
     ORDER BY e.occurred_at LIMIT p_limit FOR UPDATE SKIP LOCKED);
  GET DIAGNOSTICS events = ROW_COUNT;
  RETURN NEXT;
END;
$purge$;
ALTER FUNCTION dz23_private.webhook_purge(text, text, integer, integer) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.webhook_purge(text, text, integer, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION dz23_private.webhook_purge(text, text, integer, integer) FROM dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT EXECUTE ON FUNCTION dz23_private.webhook_purge(text, text, integer, integer) TO dz23_app;

DO $f7b5_check$
DECLARE
  v_name text;
  v_role text;
  v_table pg_catalog.regclass;
  v_owner oid := (SELECT r.oid FROM pg_catalog.pg_roles AS r WHERE r.rolname = 'dz23_migrator');
BEGIN
  FOREACH v_name IN ARRAY ARRAY['webhook_endpoints', 'webhook_outbound_events', 'webhook_deliveries', 'webhook_capture_state'] LOOP
    v_table := pg_catalog.to_regclass('public.' || v_name);
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c WHERE c.oid = v_table AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F7_WEBHOOKS_RLS_MISSING:%', v_name;
    END IF;
    IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p WHERE p.polrelid = v_table) <> (CASE WHEN v_name = 'webhook_outbound_events' THEN 3 ELSE 4 END) THEN
      RAISE EXCEPTION 'DZ23_F7_WEBHOOKS_POLICY:%', v_name;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(v_role, v_table, 'DELETE') OR pg_catalog.has_table_privilege(v_role, v_table, 'TRUNCATE')
         OR (v_role <> 'dz23_app' AND (pg_catalog.has_any_column_privilege(v_role, v_table, 'SELECT') OR pg_catalog.has_any_column_privilege(v_role, v_table, 'INSERT')
                                       OR pg_catalog.has_any_column_privilege(v_role, v_table, 'UPDATE'))) THEN
        RAISE EXCEPTION 'DZ23_F7_WEBHOOKS_PRIVILEGE:%:%', v_name, v_role;
      END IF;
    END LOOP;
    IF pg_catalog.has_column_privilege('dz23_app', v_table, 'tenant_id', 'UPDATE') OR pg_catalog.has_column_privilege('dz23_app', v_table, 'company_id', 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F7_WEBHOOKS_PRIVILEGE:%:identidade', v_name;
    END IF;
  END LOOP;
  IF pg_catalog.has_any_column_privilege('dz23_app', 'public.webhook_outbound_events'::pg_catalog.regclass, 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.webhook_deliveries'::pg_catalog.regclass, 'endpoint_id', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.webhook_deliveries'::pg_catalog.regclass, 'event_id', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F7_WEBHOOKS_PRIVILEGE:%', 'evento-ou-destino';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_proc AS p
       WHERE p.oid IN ('dz23_private.webhook_worker_companies()'::pg_catalog.regprocedure, 'dz23_private.webhook_purge(text, text, integer, integer)'::pg_catalog.regprocedure)
         AND p.proowner = v_owner AND p.prosecdef AND p.proconfig @> ARRAY['search_path=pg_catalog'] AND p.proacl IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0)) <> 2
     OR pg_catalog.has_function_privilege('dz23_app', 'dz23_private.webhook_worker_companies()', 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('dz23_scheduler', 'dz23_private.webhook_worker_companies()', 'EXECUTE')
     OR pg_catalog.has_function_privilege('dz23_scheduler', 'dz23_private.webhook_purge(text, text, integer, integer)', 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('dz23_app', 'dz23_private.webhook_purge(text, text, integer, integer)', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F7_WEBHOOKS_FUNCTION_UNSAFE:%', 'webhook';
  END IF;
END
$f7b5_check$;

SET LOCAL search_path TO DEFAULT;
