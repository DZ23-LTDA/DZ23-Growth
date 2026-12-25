-- F7-K4 (REQ-F7-052, 058 e 075 a 079; ADR-0012; R-F7-74): a ação que uma IA conectada prepara, confirma e executa. Roda na transação do
-- motor, como dz23_migrator. Número reservado para a K4.
--
--   agent_tool_operations   a mesma tabela da C5 passa a guardar também o pedido de uma conexão: qual conexão, qual função, a marca do
--                           registro que a prévia leu, o valor em centavos, e se só a pessoa, na tela, pode terminar. O resultado
--                           desconhecido ganha estado próprio (`uncertain`): ninguém repete sozinho. O dz23_app deixa de apagar.
--   connection_reads        uma linha por conexão, dia e origem: quantas linhas a conexão leu (teto do dia) e quando leu texto escrito por
--                           gente de fora (mensagem, nota recebida, arquivo), que manda a ação sensível seguinte para a tela.
--
-- O pedido de conexão usa `agent_id` = `connection_id`: não há agente. Por isso a conferência de agente vale só para o pedido sem conexão, e o
-- de conexão tem chave estrangeira para a permissão dela, na mesma empresa.
-- Travas: colunas novas sem reescrever a tabela; as conferências novas leem as linhas que existem.
-- Reversão manual: scripts/down/20270101001210_f7_acoes_conexao.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f7k4_role$
DECLARE
  v_name text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_ACOES_CONEXAO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH v_name IN ARRAY ARRAY['agent_tool_operations', 'connection_permissions', 'connection_daily_usage'] LOOP
    IF pg_catalog.to_regclass('public.' || v_name) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F7_ACOES_CONEXAO_DEPENDENCY_MISSING:%', v_name;
    END IF;
  END LOOP;
END
$f7k4_role$;

ALTER TABLE public.agent_tool_operations
  ADD COLUMN connection_id uuid,
  ADD COLUMN function_key text,
  ADD COLUMN record_fingerprint text,
  ADD COLUMN amount_cents bigint,
  ADD COLUMN needs_screen boolean DEFAULT false NOT NULL,
  ADD COLUMN touch_reason text;
ALTER TABLE public.agent_tool_operations DROP CONSTRAINT agent_tool_operations_status_check;
ALTER TABLE public.agent_tool_operations
  ADD CONSTRAINT agent_tool_operations_status_check CHECK (status = ANY (ARRAY['pending_approval'::text, 'approved'::text, 'running'::text, 'completed'::text, 'failed'::text, 'denied'::text, 'expired'::text, 'cancelled'::text, 'uncertain'::text])),
  ADD CONSTRAINT agent_tool_operations_connection_fkey FOREIGN KEY (tenant_id, company_id, connection_id) REFERENCES public.connection_permissions(tenant_id, company_id, id),
  ADD CONSTRAINT agent_tool_operations_fingerprint_check CHECK (record_fingerprint IS NULL OR record_fingerprint ~ '^[0-9a-f]{64}$'::text),
  ADD CONSTRAINT agent_tool_operations_amount_check CHECK (amount_cents IS NULL OR amount_cents BETWEEN 0 AND 100000000000),
  ADD CONSTRAINT agent_tool_operations_touch_check CHECK (touch_reason IS NULL OR touch_reason ~ '^[a-z_]{1,60}$'::text),
  -- Sem conexão, é o pedido da C5, como sempre foi. Com conexão, nada do que prende a confirmação pode faltar, e o prazo é de 10 minutos.
  ADD CONSTRAINT agent_tool_operations_connection_shape_check CHECK (
    (connection_id IS NULL AND function_key IS NULL AND record_fingerprint IS NULL AND amount_cents IS NULL AND NOT needs_screen AND touch_reason IS NULL AND status <> 'uncertain'::text)
    OR (connection_id IS NOT NULL AND agent_id = connection_id AND function_key IS NOT NULL AND function_key = tool_name AND function_key ~ '^[a-z][a-z_]*\.[a-z][a-z0-9_]*$'::text
        AND record_fingerprint IS NOT NULL AND preview_hash IS NOT NULL AND approval_class = 'human_required'::text AND status <> 'approved'::text
        AND expires_at IS NOT NULL AND expires_at > created_at AND expires_at <= created_at + '00:10:00'::interval
        AND needs_screen = (touch_reason IS NOT NULL)));
COMMENT ON COLUMN public.agent_tool_operations.connection_id IS 'F7-K4: a conexão (autorização ou chave de API) que pediu. Só ela, da mesma pessoa, confirma. Vazio = pedido da C5.';
COMMENT ON COLUMN public.agent_tool_operations.function_key IS 'F7-K4: a ficha do catálogo.';
COMMENT ON COLUMN public.agent_tool_operations.record_fingerprint IS 'F7-K4: SHA-256 do registro que a prévia leu. Mudou antes da confirmação: a prévia é refeita.';
COMMENT ON COLUMN public.agent_tool_operations.amount_cents IS 'F7-K4: valor da ação em centavos inteiros. Vazio = ação sem valor ou valor desconhecido (que vai para a tela).';
COMMENT ON COLUMN public.agent_tool_operations.needs_screen IS 'F7-K4: só a pessoa, com a sessão dela no DZ23, termina.';

CREATE INDEX idx_agent_tool_operations_same_content ON public.agent_tool_operations USING btree (tenant_id, company_id, payload_hash, completed_at)
  WHERE connection_id IS NOT NULL;

-- A função continua a mesma (as permissões por agente também a usam); só o gatilho das operações passa a olhar quem pediu.
DROP TRIGGER trg_agent_tool_operation_scope ON public.agent_tool_operations;
CREATE TRIGGER trg_agent_tool_operation_scope BEFORE INSERT OR UPDATE ON public.agent_tool_operations
  FOR EACH ROW WHEN (NEW.connection_id IS NULL) EXECUTE FUNCTION public.enforce_agent_tool_agent_scope();

CREATE FUNCTION dz23_private.agent_tool_connection_operation_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.connection_id IS NOT NULL AND NEW.status <> 'pending_approval' THEN
      RAISE EXCEPTION 'CONNECTION_OPERATION_START_INVALID' USING ERRCODE = '23514', DETAIL = 'O pedido da conexão começa esperando a confirmação.';
    END IF;
    RETURN NEW;
  END IF;
  -- O pedido não troca de dono, nem de conteúdo, nem ganha prazo: o que a pessoa leu é o que executa.
  IF NEW.connection_id IS DISTINCT FROM OLD.connection_id THEN
    RAISE EXCEPTION 'CONNECTION_OPERATION_FIXED' USING ERRCODE = '23514', DETAIL = 'connection_id';
  END IF;
  IF OLD.connection_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.function_key, NEW.requested_by, NEW.request_id, NEW.idempotency_key, NEW.payload_hash, NEW.payload_envelope, NEW.preview_hash, NEW.preview_envelope,
      NEW.record_fingerprint, NEW.amount_cents, NEW.expires_at, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.function_key, OLD.requested_by, OLD.request_id, OLD.idempotency_key, OLD.payload_hash, OLD.payload_envelope, OLD.preview_hash, OLD.preview_envelope,
      OLD.record_fingerprint, OLD.amount_cents, OLD.expires_at, OLD.created_at) THEN
    RAISE EXCEPTION 'CONNECTION_OPERATION_FIXED' USING ERRCODE = '23514', DETAIL = 'O conteúdo do pedido não muda.';
  END IF;
  IF OLD.needs_screen AND NOT NEW.needs_screen THEN
    RAISE EXCEPTION 'CONNECTION_OPERATION_FIXED' USING ERRCODE = '23514', DETAIL = 'needs_screen';
  END IF;
  IF NOT (
    (OLD.status = 'pending_approval' AND NEW.status IN ('pending_approval', 'running', 'cancelled', 'denied', 'expired'))
    OR (OLD.status = 'running' AND NEW.status IN ('completed', 'failed', 'uncertain'))
    -- O limite acabou entre a conferência e a reserva: nada rodou, e o pedido passa para a tela.
    OR (OLD.status = 'running' AND NEW.status = 'pending_approval' AND NEW.needs_screen)
    OR (OLD.status = 'uncertain' AND NEW.status IN ('completed', 'failed'))
  ) THEN
    RAISE EXCEPTION 'CONNECTION_OPERATION_TRANSITION_INVALID' USING ERRCODE = '23514', DETAIL = OLD.status || ' -> ' || NEW.status;
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.agent_tool_connection_operation_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.agent_tool_connection_operation_guard() FROM PUBLIC;
CREATE TRIGGER trg_agent_tool_connection_operation_guard BEFORE INSERT OR UPDATE ON public.agent_tool_operations
  FOR EACH ROW EXECUTE FUNCTION dz23_private.agent_tool_connection_operation_guard();
-- O pedido é a prova do que foi confirmado: quem usa o sistema não apaga.
REVOKE DELETE, TRUNCATE ON TABLE public.agent_tool_operations FROM dz23_app;

CREATE TABLE public.connection_reads (
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    connection_id uuid NOT NULL,
    business_date date NOT NULL,
    source text NOT NULL,
    rows_read bigint DEFAULT 0 NOT NULL,
    foreign_text_at timestamp with time zone,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    CONSTRAINT connection_reads_pkey PRIMARY KEY (tenant_id, company_id, connection_id, business_date, source),
    CONSTRAINT connection_reads_connection_fkey FOREIGN KEY (tenant_id, company_id, connection_id) REFERENCES public.connection_permissions(tenant_id, company_id, id),
    CONSTRAINT connection_reads_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT connection_reads_source_check CHECK (source ~ '^(geral|conversa:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$'::text),
    CONSTRAINT connection_reads_rows_check CHECK (rows_read >= 0)
);
COMMENT ON TABLE public.connection_reads IS 'F7-K4: linhas lidas por conexão no dia e quando ela leu texto escrito por gente de fora. Nenhum conteúdo fica aqui.';

-- Os privilégios padrão do esquema dão tudo ao dz23_app em tabela nova: tira antes do mínimo.
ALTER TABLE public.connection_reads ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.connection_reads FORCE ROW LEVEL SECURITY;
CREATE POLICY connection_reads_app_select ON public.connection_reads FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY connection_reads_app_insert ON public.connection_reads FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY connection_reads_app_update ON public.connection_reads FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY connection_reads_migrator ON public.connection_reads TO dz23_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON TABLE public.connection_reads FROM PUBLIC;
REVOKE ALL ON TABLE public.connection_reads FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.connection_reads TO dz23_app;
GRANT UPDATE (rows_read, foreign_text_at, updated_at) ON TABLE public.connection_reads TO dz23_app;

-- Conferência final: qualquer desvio desfaz a migração inteira.
DO $f7k4_check$
DECLARE
  v_name text;
BEGIN
  FOREACH v_name IN ARRAY ARRAY['agent_tool_operations', 'connection_reads'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c WHERE c.oid = pg_catalog.to_regclass('public.' || v_name) AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F7_ACOES_CONEXAO_RLS_MISSING:%', v_name;
    END IF;
    IF pg_catalog.has_table_privilege('dz23_app', 'public.' || v_name, 'DELETE') OR pg_catalog.has_table_privilege('dz23_app', 'public.' || v_name, 'TRUNCATE') THEN
      RAISE EXCEPTION 'DZ23_F7_ACOES_CONEXAO_PRIVILEGE:%:DELETE', v_name;
    END IF;
  END LOOP;
  FOREACH v_name IN ARRAY ARRAY['tenant_id', 'company_id', 'connection_id', 'business_date', 'source'] LOOP
    IF pg_catalog.has_column_privilege('dz23_app', 'public.connection_reads', v_name, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F7_ACOES_CONEXAO_PRIVILEGE:connection_reads:%:UPDATE', v_name;
    END IF;
  END LOOP;
  FOREACH v_name IN ARRAY ARRAY['dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_table_privilege(v_name, 'public.connection_reads', 'SELECT') OR pg_catalog.has_table_privilege(v_name, 'public.connection_reads', 'INSERT')
      OR pg_catalog.has_table_privilege(v_name, 'public.connection_reads', 'UPDATE') OR pg_catalog.has_table_privilege(v_name, 'public.connection_reads', 'DELETE') THEN
      RAISE EXCEPTION 'DZ23_F7_ACOES_CONEXAO_PRIVILEGE:connection_reads:%', v_name;
    END IF;
  END LOOP;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t WHERE t.tgrelid = 'public.agent_tool_operations'::pg_catalog.regclass AND NOT t.tgisinternal AND t.tgenabled <> 'D'
       AND t.tgname IN ('trg_agent_tool_operation_scope', 'trg_agent_tool_connection_operation_guard')) <> 2 THEN
    RAISE EXCEPTION 'DZ23_F7_ACOES_CONEXAO_TRIGGER_MISSING';
  END IF;
END
$f7k4_check$;

SET LOCAL search_path TO DEFAULT;