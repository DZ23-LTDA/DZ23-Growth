-- F7-FILA-EXTERNA, bloco a (PEND-268, R-F7-88): a fila do que sai do DZ23. Migração para a frente; roda na transação do motor, como dz23_migrator.
--
--   outside_sends                        um pedido a alguém de fora (hoje: cobrança), gravado na mesma transação do registro. Quem grava só insere e lê.
--   dz23_private.outside_send_claim      pega a vez, que vence em 2 minutos. É a única saída do pedido cifrado.
--   dz23_private.outside_send_finish     conclui, só com a ficha da vez vigente. Apaga o pedido e, se nada saiu, devolve o limite da conexão.
--   dz23_private.outside_send_purge      limpeza por prazo; pedido aberto há mais de 7 dias é encerrado como incerto e perde o conteúdo.
--   connection_daily_usage_guard         passa a aceitar a devolução do limite quando todo envio daquele pedido terminou sem sair (definição anterior: 001820).
--
-- O número é maior que 001830 porque a guarda do limite é refeita aqui, e a definição anterior é a da 001820.
-- Reversão manual: scripts/down/20270101001840_f7_envios_para_fora.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f7envios_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_ENVIOS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.connection_daily_usage') IS NULL OR pg_catalog.to_regprocedure('dz23_private.connection_daily_usage_guard()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F7_ENVIOS_DEPENDENCY_MISSING:%', 'connection_daily_usage';
  END IF;
END
$f7envios_role$;

CREATE TABLE public.outside_sends (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    kind text NOT NULL,
    record_id uuid NOT NULL,
    send_key text NOT NULL,
    request jsonb,
    requested_by text NOT NULL,
    operation_id uuid,
    state text DEFAULT 'aguardando'::text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    next_attempt_at timestamp with time zone DEFAULT pg_catalog.clock_timestamp(),
    lease_token uuid,
    lease_until timestamp with time zone,
    result_code text,
    finished_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT pg_catalog.clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.clock_timestamp() NOT NULL,
    CONSTRAINT outside_sends_pkey PRIMARY KEY (id),
    CONSTRAINT outside_sends_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT outside_sends_kind_check CHECK (kind = ANY (ARRAY['cobranca_gerar'::text, 'cobranca_cancelar'::text, 'cobranca_reemitir'::text, 'cobranca_consultar'::text])),
    CONSTRAINT outside_sends_text_check CHECK (pg_catalog.char_length(send_key) BETWEEN 1 AND 200 AND pg_catalog.char_length(requested_by) BETWEEN 1 AND 200),
    CONSTRAINT outside_sends_request_check CHECK (request IS NULL OR (pg_catalog.jsonb_typeof(request) = 'object' AND pg_catalog.pg_column_size(request) <= 65536)),
    CONSTRAINT outside_sends_state_check CHECK (state = ANY (ARRAY['aguardando'::text, 'enviando'::text, 'enviado'::text, 'nao_saiu'::text, 'incerto'::text])),
    CONSTRAINT outside_sends_attempts_check CHECK (attempts >= 0 AND (attempts > 0 OR state = ANY (ARRAY['aguardando'::text, 'incerto'::text]))),
    CONSTRAINT outside_sends_turn_check CHECK ((state = 'enviando'::text) = (lease_token IS NOT NULL) AND (lease_token IS NULL) = (lease_until IS NULL)),
    CONSTRAINT outside_sends_next_check CHECK ((state = 'aguardando'::text) = (next_attempt_at IS NOT NULL)),
    CONSTRAINT outside_sends_done_check CHECK ((state = ANY (ARRAY['enviado'::text, 'nao_saiu'::text, 'incerto'::text])) = (finished_at IS NOT NULL) AND (finished_at IS NULL OR request IS NULL)),
    CONSTRAINT outside_sends_code_check CHECK (result_code IS NULL OR result_code ~ '^[A-Z][A-Z0-9_]{0,99}$'::text)
);
COMMENT ON TABLE public.outside_sends IS 'F7-FILA-EXTERNA: pedido a alguém de fora do DZ23, gravado com o registro. Terminado sem sair, ou incerto, é pendência de requested_by.';
COMMENT ON COLUMN public.outside_sends.request IS 'O pedido, cifrado pelo servidor. Some quando o envio termina. O dz23_app não lê: sai só com a vez.';
COMMENT ON COLUMN public.outside_sends.operation_id IS 'O pedido da conexão (IA) que mandou enviar, para o limite voltar se nada sair.';
-- Um envio aberto por registro. A consulta anda ao lado: ela não muda nada lá fora.
CREATE UNIQUE INDEX uq_outside_sends_open ON public.outside_sends USING btree (tenant_id, company_id, record_id, (kind = 'cobranca_consultar'::text))
  WHERE (state = ANY (ARRAY['aguardando'::text, 'enviando'::text]));
CREATE INDEX idx_outside_sends_record ON public.outside_sends USING btree (tenant_id, company_id, record_id, created_at DESC);
CREATE INDEX idx_outside_sends_operation ON public.outside_sends USING btree (tenant_id, company_id, operation_id) WHERE (operation_id IS NOT NULL);

ALTER TABLE public.outside_sends ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.outside_sends FORCE ROW LEVEL SECURITY;
CREATE POLICY outside_sends_app_select ON public.outside_sends FOR SELECT TO dz23_app USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY outside_sends_app_insert ON public.outside_sends FOR INSERT TO dz23_app WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY outside_sends_migrator ON public.outside_sends TO dz23_migrator USING (true) WITH CHECK (true);

-- Estado, tentativas e vez ficam fora do INSERT: a linha nasce sempre "aguardando". O pedido e a ficha da vez ficam fora do SELECT.
-- `xmin` entra porque a conferência das ações conta as linhas novas de cada transação (record-guard.ts).
REVOKE ALL ON TABLE public.outside_sends FROM PUBLIC, dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT INSERT (id, tenant_id, company_id, kind, record_id, send_key, request, requested_by, operation_id) ON TABLE public.outside_sends TO dz23_app;
GRANT SELECT (id, tenant_id, company_id, kind, record_id, send_key, requested_by, operation_id, state, attempts, next_attempt_at, lease_until, result_code, finished_at, created_at, updated_at, xmin)
  ON TABLE public.outside_sends TO dz23_app;

-- Com p_id: aquele envio, sem esperar a hora marcada. Sem p_id: o próximo vencido. Vez vencida (quem enviava caiu) pode ser retomada.
CREATE FUNCTION dz23_private.outside_send_claim(p_id uuid, p_kinds text[])
    RETURNS TABLE(id uuid, kind text, record_id uuid, send_key text, request jsonb, requested_by text, operation_id uuid, attempts integer, created_at timestamp with time zone, lease_token uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $claim$
#variable_conflict use_column
DECLARE
  v_tenant text := NULLIF(pg_catalog.current_setting('dz23.tenant_id', true), '');
  v_company text := NULLIF(pg_catalog.current_setting('dz23.company_id', true), '');
  v_now timestamp with time zone := pg_catalog.clock_timestamp();
BEGIN
  IF v_tenant IS NULL OR v_company IS NULL THEN
    RAISE EXCEPTION 'OUTSIDE_SEND_SCOPE_MISSING' USING ERRCODE = '42501', DETAIL = 'A vez só vale para a empresa da transação.';
  END IF;
  RETURN QUERY
  UPDATE public.outside_sends AS s
     SET state = 'enviando', attempts = s.attempts + 1, next_attempt_at = NULL, lease_token = pg_catalog.gen_random_uuid(),
         lease_until = v_now + interval '2 minutes', updated_at = v_now
   WHERE s.id = (
     SELECT o.id FROM public.outside_sends AS o
      WHERE o.tenant_id = v_tenant AND o.company_id = v_company AND (p_id IS NULL OR o.id = p_id) AND o.kind = ANY (p_kinds)
        AND ((o.state = 'aguardando' AND (p_id IS NOT NULL OR o.next_attempt_at <= v_now)) OR (o.state = 'enviando' AND o.lease_until < v_now))
      ORDER BY COALESCE(o.next_attempt_at, o.lease_until), o.id LIMIT 1 FOR UPDATE SKIP LOCKED)
  RETURNING s.id, s.kind, s.record_id, s.send_key, s.request, s.requested_by, s.operation_id, s.attempts, s.created_at, s.lease_token;
END;
$claim$;

-- Todo envio daquele pedido terminou, e nenhum saiu nem pode ter saído.
CREATE FUNCTION dz23_private.outside_operation_returned(p_tenant_id text, p_company_id text, p_operation_id uuid) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog'
    AS $returned$
  SELECT COALESCE(pg_catalog.bool_and(s.state = 'nao_saiu'), false) FROM public.outside_sends AS s
   WHERE s.tenant_id = p_tenant_id AND s.company_id = p_company_id AND s.operation_id = p_operation_id
$returned$;

-- 'de_novo': volta à fila para daqui a p_retry_seconds. false = a vez venceu, ou é de outro: nada muda.
CREATE FUNCTION dz23_private.outside_send_finish(p_id uuid, p_lease_token uuid, p_outcome text, p_code text, p_retry_seconds integer) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $finish$
DECLARE
  v_tenant text := NULLIF(pg_catalog.current_setting('dz23.tenant_id', true), '');
  v_company text := NULLIF(pg_catalog.current_setting('dz23.company_id', true), '');
  v_now timestamp with time zone := pg_catalog.clock_timestamp();
  v_operation uuid;
BEGIN
  IF v_tenant IS NULL OR v_company IS NULL THEN
    RAISE EXCEPTION 'OUTSIDE_SEND_SCOPE_MISSING' USING ERRCODE = '42501', DETAIL = 'A conclusão só vale para a empresa da transação.';
  END IF;
  IF p_outcome IS NULL OR p_outcome <> ALL (ARRAY['enviado', 'nao_saiu', 'incerto', 'de_novo']) OR (p_outcome = 'de_novo') IS DISTINCT FROM (p_retry_seconds IS NOT NULL)
     OR p_retry_seconds NOT BETWEEN 1 AND 86400 THEN
    RAISE EXCEPTION 'OUTSIDE_SEND_ARGUMENT_INVALID' USING ERRCODE = '22023';
  END IF;
  UPDATE public.outside_sends AS s
     SET state = CASE WHEN p_outcome = 'de_novo' THEN 'aguardando' ELSE p_outcome END, result_code = p_code, updated_at = v_now, lease_token = NULL, lease_until = NULL,
         next_attempt_at = CASE WHEN p_outcome = 'de_novo' THEN v_now + pg_catalog.make_interval(secs => p_retry_seconds) END,
         finished_at = CASE WHEN p_outcome <> 'de_novo' THEN v_now END,
         request = CASE WHEN p_outcome = 'de_novo' THEN s.request END
   WHERE s.id = p_id AND s.tenant_id = v_tenant AND s.company_id = v_company AND s.state = 'enviando' AND s.lease_token = p_lease_token AND s.lease_until >= v_now
  RETURNING s.operation_id INTO v_operation;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  IF p_outcome = 'nao_saiu' AND v_operation IS NOT NULL THEN
    -- Quem pediu pode estar gravando o resultado agora: espera, para ver o que ficou. Ainda "reservada", a guarda devolve quando o resultado chegar.
    PERFORM 1 FROM public.connection_daily_usage AS u WHERE u.tenant_id = v_tenant AND u.company_id = v_company AND u.operation_id = v_operation FOR UPDATE;
    UPDATE public.connection_daily_usage AS u SET status = 'devolvida', settled_at = pg_catalog.clock_timestamp()
     WHERE u.tenant_id = v_tenant AND u.company_id = v_company AND u.operation_id = v_operation AND u.status = ANY (ARRAY['concluida', 'incerta'])
       AND dz23_private.outside_operation_returned(v_tenant, v_company, v_operation);
  END IF;
  RETURN true;
END;
$finish$;

CREATE FUNCTION dz23_private.outside_send_purge(p_days integer, p_limit integer) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $purge$
DECLARE
  v_tenant text := NULLIF(pg_catalog.current_setting('dz23.tenant_id', true), '');
  v_company text := NULLIF(pg_catalog.current_setting('dz23.company_id', true), '');
  v_now timestamp with time zone := pg_catalog.clock_timestamp();
  v_removed integer;
BEGIN
  IF v_tenant IS NULL OR v_company IS NULL THEN
    RAISE EXCEPTION 'OUTSIDE_SEND_SCOPE_MISSING' USING ERRCODE = '42501', DETAIL = 'A limpeza só vale para a empresa da transação.';
  END IF;
  IF p_days IS NULL OR p_days NOT BETWEEN 30 AND 365 OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 5000 THEN
    RAISE EXCEPTION 'OUTSIDE_SEND_ARGUMENT_INVALID' USING ERRCODE = '22023';
  END IF;
  UPDATE public.outside_sends AS s
     SET state = 'incerto', result_code = 'OUTSIDE_SEND_EXPIRED', request = NULL, lease_token = NULL, lease_until = NULL, next_attempt_at = NULL, finished_at = v_now, updated_at = v_now
   WHERE s.tenant_id = v_tenant AND s.company_id = v_company AND s.created_at < v_now - interval '7 days'
     AND (s.state = 'aguardando' OR (s.state = 'enviando' AND s.lease_until < v_now));
  DELETE FROM public.outside_sends AS gone WHERE gone.id IN (
    SELECT s.id FROM public.outside_sends AS s
     WHERE s.tenant_id = v_tenant AND s.company_id = v_company AND s.finished_at < v_now - pg_catalog.make_interval(days => p_days)
     ORDER BY s.finished_at LIMIT p_limit FOR UPDATE SKIP LOCKED);
  GET DIAGNOSTICS v_removed = ROW_COUNT;
  RETURN v_removed;
END;
$purge$;

ALTER FUNCTION dz23_private.outside_send_claim(uuid, text[]) OWNER TO dz23_migrator;
ALTER FUNCTION dz23_private.outside_operation_returned(text, text, uuid) OWNER TO dz23_migrator;
ALTER FUNCTION dz23_private.outside_send_finish(uuid, uuid, text, text, integer) OWNER TO dz23_migrator;
ALTER FUNCTION dz23_private.outside_send_purge(integer, integer) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.outside_send_claim(uuid, text[]) FROM PUBLIC, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON FUNCTION dz23_private.outside_operation_returned(text, text, uuid) FROM PUBLIC, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON FUNCTION dz23_private.outside_send_finish(uuid, uuid, text, text, integer) FROM PUBLIC, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON FUNCTION dz23_private.outside_send_purge(integer, integer) FROM PUBLIC, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT EXECUTE ON FUNCTION dz23_private.outside_send_claim(uuid, text[]) TO dz23_app;
GRANT EXECUTE ON FUNCTION dz23_private.outside_operation_returned(text, text, uuid) TO dz23_app;
GRANT EXECUTE ON FUNCTION dz23_private.outside_send_finish(uuid, uuid, text, text, integer) TO dz23_app;
GRANT EXECUTE ON FUNCTION dz23_private.outside_send_purge(integer, integer) TO dz23_app;

CREATE OR REPLACE FUNCTION dz23_private.connection_daily_usage_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_returned boolean := false;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'reservada' THEN
      RAISE EXCEPTION 'CONNECTION_USAGE_START_INVALID' USING ERRCODE = '23514', DETAIL = 'A operação começa reservada.';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.status IN ('concluida', 'incerta', 'devolvida') THEN
    v_returned := dz23_private.outside_operation_returned(OLD.tenant_id, OLD.company_id, OLD.operation_id);
  END IF;
  -- Tudo o que este pedido mandou para fora terminou sem sair antes de quem pediu dizer "feito": o limite volta, sem recontar.
  IF v_returned AND NEW.status IN ('concluida', 'incerta') THEN
    NEW := OLD;
    NEW.status := 'devolvida';
    NEW.settled_at := COALESCE(OLD.settled_at, pg_catalog.clock_timestamp());
    RETURN NEW;
  END IF;
  -- Incerta ainda pode ser esclarecida, e devolvida que a rota confirmou depois conta. Concluída é final, menos quando nada do que ela pôs na fila saiu.
  IF NOT (
    (OLD.status = 'reservada' AND NEW.status IN ('concluida', 'incerta', 'devolvida'))
    OR (OLD.status = 'incerta' AND NEW.status IN ('concluida', 'devolvida'))
    OR (OLD.status = 'devolvida' AND NEW.status = 'concluida')
    OR (OLD.status = 'concluida' AND NEW.status = 'devolvida' AND v_returned)
  ) THEN
    RAISE EXCEPTION 'CONNECTION_USAGE_TRANSITION_INVALID' USING ERRCODE = '23514', DETAIL = 'Operação encerrada não muda.';
  END IF;
  -- A quantidade real só entra com a conclusão, e só para mais. Quem não contava nota, mensagem ou exclusão continua sem contar.
  IF (NEW.items, NEW.invoices, NEW.messages, NEW.deletions) IS DISTINCT FROM (OLD.items, OLD.invoices, OLD.messages, OLD.deletions)
     AND (NEW.status <> 'concluida' OR NEW.items < OLD.items
       OR NEW.invoices < OLD.invoices OR (OLD.invoices = 0 AND NEW.invoices <> 0)
       OR NEW.messages < OLD.messages OR (OLD.messages = 0 AND NEW.messages <> 0)
       OR NEW.deletions < OLD.deletions OR (OLD.deletions = 0 AND NEW.deletions <> 0)) THEN
    RAISE EXCEPTION 'CONNECTION_USAGE_COUNT_INVALID' USING ERRCODE = '23514', DETAIL = 'A quantidade só aumenta, e só quando a operação termina.';
  END IF;
  RETURN NEW;
END;
$guard$;

-- Conferência final: qualquer desvio desfaz a migração inteira.
DO $f7envios_check$
DECLARE
  v_table pg_catalog.regclass := 'public.outside_sends'::pg_catalog.regclass;
  v_owner oid := (SELECT r.oid FROM pg_catalog.pg_roles AS r WHERE r.rolname = 'dz23_migrator');
  v_role text;
  v_function text;
  v_column text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c WHERE c.oid = v_table AND c.relrowsecurity AND c.relforcerowsecurity)
     OR (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p WHERE p.polrelid = v_table) <> 3 THEN
    RAISE EXCEPTION 'DZ23_F7_ENVIOS_RLS_MISSING';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_table_privilege(v_role, v_table, 'DELETE') OR pg_catalog.has_table_privilege(v_role, v_table, 'TRUNCATE') OR pg_catalog.has_any_column_privilege(v_role, v_table, 'UPDATE')
       OR (v_role <> 'dz23_app' AND (pg_catalog.has_any_column_privilege(v_role, v_table, 'SELECT') OR pg_catalog.has_any_column_privilege(v_role, v_table, 'INSERT'))) THEN
      RAISE EXCEPTION 'DZ23_F7_ENVIOS_PRIVILEGE:%', v_role;
    END IF;
  END LOOP;
  FOREACH v_column IN ARRAY ARRAY['request', 'lease_token'] LOOP
    IF pg_catalog.has_column_privilege('dz23_app', v_table, v_column, 'SELECT') THEN
      RAISE EXCEPTION 'DZ23_F7_ENVIOS_PRIVILEGE:%', v_column;
    END IF;
  END LOOP;
  FOREACH v_column IN ARRAY ARRAY['state', 'attempts', 'next_attempt_at', 'lease_token', 'lease_until', 'result_code', 'finished_at', 'created_at', 'updated_at'] LOOP
    IF pg_catalog.has_column_privilege('dz23_app', v_table, v_column, 'INSERT') THEN
      RAISE EXCEPTION 'DZ23_F7_ENVIOS_PRIVILEGE:%', v_column;
    END IF;
  END LOOP;
  FOREACH v_function IN ARRAY ARRAY['dz23_private.outside_send_claim(uuid, text[])', 'dz23_private.outside_send_finish(uuid, uuid, text, text, integer)', 'dz23_private.outside_send_purge(integer, integer)'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p WHERE p.oid = v_function::pg_catalog.regprocedure AND p.proowner = v_owner AND p.prosecdef
          AND p.proconfig @> ARRAY['search_path=pg_catalog'] AND p.proacl IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0))
       OR NOT pg_catalog.has_function_privilege('dz23_app', v_function, 'EXECUTE') OR pg_catalog.has_function_privilege('dz23_scheduler', v_function, 'EXECUTE')
       OR pg_catalog.has_function_privilege('dz23_rotation_verifier', v_function, 'EXECUTE') OR pg_catalog.has_function_privilege('dz23_omnichannel_worker', v_function, 'EXECUTE') THEN
      RAISE EXCEPTION 'DZ23_F7_ENVIOS_FUNCTION_UNSAFE:%', v_function;
    END IF;
  END LOOP;
END
$f7envios_check$;

SET LOCAL search_path TO DEFAULT;
