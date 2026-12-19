-- F5-D6 (ADR-0008 §2.6, §2.7, §2.9 e §8; plano da F5, tarefa D6): venda offline do PDV — aparelho, fila sincronizada com
-- idempotência e conflitos visíveis, e o fechamento que nunca engole venda pendente. Migração para a frente; roda na transação do
-- motor, como dz23_migrator. Só cria (nenhum dado existente muda; nada é apagado).
--
-- 1. public.pos_devices: o aparelho (UUID gerado no navegador, `estado.deviceId`) ligado a um terminal. `active` (desativar =
--    pos.approve), `last_heartbeat_at`, `pending_count` e `oldest_sold_at` do último heartbeat: a guarda do fechamento lê aqui
--    (aparelho com fila ou sem notícia há mais de 5 min recusa o fechamento). Único por empresa; a unidade é SEMPRE a do terminal
--    (gatilho). Nada de segredo, token ou senha.
-- 2. public.pos_offline_sales: cada venda que chegou da fila de um aparelho — UNIQUE (tenant, empresa, aparelho, client_sale_id),
--    impressão digital, data declarada (`sold_at`) e de recebimento (`received_at`), estado (aceita | pendencia_estoque |
--    recusada), conflitos (jsonb), `late_sync` (chegou depois de um fechamento forçado), o corpo recebido (`payload`, SEM dado de
--    cartão: CHECK com dz23_private.f5_contains_card_number) e a venda gravada. "Recusada" nunca é descartada; a linha só muda na
--    resolução da pendência (gatilho de guarda) e nunca é apagada.
-- 3. public.pos_sales.sold_at (timestamptz, nula na venda online): a data real da venda offline (data de negócio limitada à janela
--    do turno); `created_at` continua sendo o recebimento.
--
-- Índices: os das tabelas novas (vazias) — o único por aparelho e venda (alvo do ON CONFLICT do serviço), o da lista de pendências
-- (received_at DESC, id DESC) e o do terminal (guarda). Nenhuma tabela existente ganha índice nem é reescrita (a coluna nova é
-- nula, sem DEFAULT: ALTER instantâneo).
-- RLS: ENABLE + FORCE com políticas por empresa e unidade da sessão (sem unidade: visível a todos da empresa). Privilégios:
-- REVOKE ALL + GRANT mínimo (sem DELETE; UPDATE só nas colunas que mudam). lock_timeout curto: falha rápido em vez de parar a API.
-- Reversão manual: scripts/down/20261213001000_f5_sincronizacao_offline.sql (recusa se houver aparelho, venda offline ou sold_at).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f5d6_role$
DECLARE
  v_dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_SINCRONIZACAO_OFFLINE_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH v_dependency IN ARRAY ARRAY['public.pos_terminals', 'public.pos_cash_registers', 'public.pos_sales', 'public.pos_settings',
                                      'public.pos_shift_events'] LOOP
    IF pg_catalog.to_regclass(v_dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F5_SINCRONIZACAO_OFFLINE_DEPENDENCY_MISSING:%', v_dependency
        USING HINT = 'As migrações 20261213000300 (F5-D1) e 20261213000750 (F5-D3) precisam estar aplicadas.';
    END IF;
  END LOOP;
  IF pg_catalog.to_regprocedure('dz23_private.f5_contains_card_number(text)') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F5_SINCRONIZACAO_OFFLINE_DEPENDENCY_MISSING:%', 'dz23_private.f5_contains_card_number(text) (F5-D4, 20261213000450)';
  END IF;
  FOREACH v_dependency IN ARRAY ARRAY['pos_terminals_tenant_company_id_key', 'pos_cash_registers_tenant_company_id_key', 'pos_sales_tenant_company_id_key'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = v_dependency AND contype = 'u') THEN
      RAISE EXCEPTION 'DZ23_F5_SINCRONIZACAO_OFFLINE_DEPENDENCY_MISSING:%', v_dependency;
    END IF;
  END LOOP;
END
$f5d6_role$;

-- 1. Aparelhos ------------------------------------------------------------------------------------------------------------
CREATE TABLE public.pos_devices (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    business_unit_id uuid,
    device_id uuid NOT NULL,
    terminal_id uuid NOT NULL,
    active boolean DEFAULT true NOT NULL,
    last_heartbeat_at timestamp with time zone,
    pending_count integer DEFAULT 0 NOT NULL,
    oldest_sold_at timestamp with time zone,
    deactivated_at timestamp with time zone,
    deactivated_by text,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT pos_devices_pkey PRIMARY KEY (id),
    CONSTRAINT pos_devices_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT pos_devices_device_key UNIQUE (tenant_id, company_id, device_id),
    CONSTRAINT pos_devices_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT pos_devices_pending_count_check CHECK ((pending_count >= 0) AND (pending_count <= 100000)),
    CONSTRAINT pos_devices_deactivation_check CHECK ((active AND (deactivated_at IS NULL) AND (deactivated_by IS NULL))
      OR ((NOT active) AND (deactivated_at IS NOT NULL) AND (deactivated_by IS NOT NULL) AND (pg_catalog.btrim(deactivated_by) <> ''))),
    CONSTRAINT pos_devices_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200
      AND ((updated_by IS NULL) OR pg_catalog.char_length(updated_by) BETWEEN 1 AND 200)),
    CONSTRAINT pos_devices_terminal_fkey FOREIGN KEY (tenant_id, company_id, terminal_id)
      REFERENCES public.pos_terminals (tenant_id, company_id, id) ON DELETE RESTRICT
);

COMMENT ON TABLE public.pos_devices IS
  'F5-D6 (ADR-0008 §2.7, §2.9): aparelho do PDV (UUID gerado no navegador) ligado a um terminal, registrado com pos.create só com a venda offline ligada; trocar de terminal só com a fila vazia; desativar com pos.approve. last_heartbeat_at, pending_count e oldest_sold_at vêm do heartbeat (telemetria): a guarda do fechamento recusa com aparelho com fila ou sem notícia há mais de 5 min. Nunca apagado.';

CREATE INDEX pos_devices_terminal_idx ON public.pos_devices USING btree (tenant_id, company_id, terminal_id, device_id);

-- A unidade do aparelho é SEMPRE a do terminal (quem grava não escolhe); terminal invisível → recusa. Identidade imutável.
CREATE FUNCTION dz23_private.f5_pos_devices_scope() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $scope$
DECLARE
  v_unit uuid;
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.device_id IS DISTINCT FROM OLD.device_id OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by) THEN
    RAISE EXCEPTION 'POS_DEVICE_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_POS_DEVICE_IMMUTABLE',
      DETAIL = 'A identidade do aparelho (empresa, id e quem registrou) não muda.';
  END IF;
  IF TG_OP = 'INSERT' OR NEW.terminal_id IS DISTINCT FROM OLD.terminal_id THEN
    SELECT terminal.business_unit_id INTO v_unit
      FROM public.pos_terminals AS terminal
     WHERE terminal.tenant_id = NEW.tenant_id AND terminal.company_id = NEW.company_id AND terminal.id = NEW.terminal_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'POS_TERMINAL_NOT_FOUND' USING ERRCODE = '42501', HINT = 'DZ23_POS_TERMINAL_NOT_FOUND',
        DETAIL = 'O terminal não existe nesta empresa (ou é de uma unidade fora do seu acesso).';
    END IF;
    NEW.business_unit_id := v_unit;
  ELSIF NEW.business_unit_id IS DISTINCT FROM OLD.business_unit_id THEN
    RAISE EXCEPTION 'POS_DEVICE_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_POS_DEVICE_IMMUTABLE',
      DETAIL = 'A unidade do aparelho é sempre a do terminal.';
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.created_at := pg_catalog.now();
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$scope$;
ALTER FUNCTION dz23_private.f5_pos_devices_scope() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_pos_devices_scope() FROM PUBLIC;

CREATE FUNCTION dz23_private.f5_pos_devices_no_delete() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $reject$
BEGIN
  RAISE EXCEPTION 'POS_DEVICE_NO_DELETE' USING ERRCODE = '42501', HINT = 'DZ23_POS_DEVICE_NO_DELETE',
    DETAIL = 'Aparelho do caixa não é apagado: desative com pos.approve (o histórico da guarda depende dele).';
END;
$reject$;
ALTER FUNCTION dz23_private.f5_pos_devices_no_delete() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_pos_devices_no_delete() FROM PUBLIC;

CREATE TRIGGER trg_pos_devices_scope BEFORE INSERT OR UPDATE ON public.pos_devices
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_pos_devices_scope();
CREATE TRIGGER trg_pos_devices_no_delete BEFORE DELETE ON public.pos_devices
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_pos_devices_no_delete();

ALTER TABLE public.pos_devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pos_devices FORCE ROW LEVEL SECURITY;
CREATE POLICY pos_devices_app_select ON public.pos_devices FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))
    AND ((business_unit_id IS NULL) OR ((business_unit_id)::text = ANY (COALESCE(pg_catalog.string_to_array(NULLIF(pg_catalog.current_setting('dz23.business_unit_ids'::text, true), ''::text), ','::text), ARRAY[]::text[])))));
CREATE POLICY pos_devices_app_insert ON public.pos_devices FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))
    AND ((business_unit_id IS NULL) OR ((business_unit_id)::text = ANY (COALESCE(pg_catalog.string_to_array(NULLIF(pg_catalog.current_setting('dz23.business_unit_ids'::text, true), ''::text), ','::text), ARRAY[]::text[])))));
CREATE POLICY pos_devices_app_update ON public.pos_devices FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))
    AND ((business_unit_id IS NULL) OR ((business_unit_id)::text = ANY (COALESCE(pg_catalog.string_to_array(NULLIF(pg_catalog.current_setting('dz23.business_unit_ids'::text, true), ''::text), ','::text), ARRAY[]::text[])))))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))
    AND ((business_unit_id IS NULL) OR ((business_unit_id)::text = ANY (COALESCE(pg_catalog.string_to_array(NULLIF(pg_catalog.current_setting('dz23.business_unit_ids'::text, true), ''::text), ','::text), ARRAY[]::text[])))));
CREATE POLICY pos_devices_migrator ON public.pos_devices TO dz23_migrator USING (true) WITH CHECK (true);

-- Os privilégios padrão do esquema dão SELECT/INSERT/UPDATE/DELETE a dz23_app em tabela nova: tira tudo antes do GRANT mínimo.
REVOKE ALL ON TABLE public.pos_devices FROM PUBLIC;
REVOKE ALL ON TABLE public.pos_devices FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.pos_devices TO dz23_app;
GRANT UPDATE (terminal_id, active, last_heartbeat_at, pending_count, oldest_sold_at, deactivated_at, deactivated_by, updated_at, updated_by) ON TABLE public.pos_devices TO dz23_app;

-- 2. Vendas offline recebidas ------------------------------------------------------------------------------------------------
CREATE TABLE public.pos_offline_sales (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    business_unit_id uuid,
    device_id uuid NOT NULL,
    client_sale_id uuid NOT NULL,
    terminal_id uuid,
    register_id uuid,
    sale_id uuid,
    fingerprint text NOT NULL,
    sold_at timestamp with time zone NOT NULL,
    received_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    state text NOT NULL,
    reason_code text,
    reason_message text,
    conflicts jsonb DEFAULT '[]'::jsonb NOT NULL,
    late_sync boolean DEFAULT false NOT NULL,
    payload jsonb NOT NULL,
    resolved_at timestamp with time zone,
    resolved_by text,
    resolution text,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT pos_offline_sales_pkey PRIMARY KEY (id),
    CONSTRAINT pos_offline_sales_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT pos_offline_sales_client_sale_key UNIQUE (tenant_id, company_id, device_id, client_sale_id),
    CONSTRAINT pos_offline_sales_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT pos_offline_sales_fingerprint_check CHECK ((fingerprint ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT pos_offline_sales_state_check CHECK ((state = ANY (ARRAY['aceita'::text, 'pendencia_estoque'::text, 'recusada'::text]))),
    CONSTRAINT pos_offline_sales_outcome_check CHECK (((state = 'recusada'::text) AND (sale_id IS NULL) AND (reason_code IS NOT NULL))
      OR ((state <> 'recusada'::text) AND (sale_id IS NOT NULL))),
    CONSTRAINT pos_offline_sales_reason_check CHECK (((reason_code IS NULL) OR (reason_code ~ '^[A-Z0-9_]{3,80}$'::text))
      AND ((reason_message IS NULL) OR ((pg_catalog.char_length(reason_message) BETWEEN 1 AND 500) AND NOT dz23_private.f5_contains_card_number(reason_message)))),
    CONSTRAINT pos_offline_sales_conflicts_check CHECK ((pg_catalog.jsonb_typeof(conflicts) = 'array'::text)),
    CONSTRAINT pos_offline_sales_payload_check CHECK (((pg_catalog.jsonb_typeof(payload) = 'object'::text) AND (NOT dz23_private.f5_contains_card_number((payload)::text))
      AND (pg_catalog.octet_length((payload)::text) <= 1048576))),
    CONSTRAINT pos_offline_sales_resolution_check CHECK (((resolved_at IS NULL) AND (resolved_by IS NULL) AND (resolution IS NULL))
      OR ((resolved_at IS NOT NULL) AND (resolved_by IS NOT NULL) AND (pg_catalog.btrim(resolved_by) <> '') AND (resolution = ANY (ARRAY['baixada'::text, 'estornada'::text])))),
    CONSTRAINT pos_offline_sales_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200
      AND ((updated_by IS NULL) OR pg_catalog.char_length(updated_by) BETWEEN 1 AND 200)),
    CONSTRAINT pos_offline_sales_terminal_fkey FOREIGN KEY (tenant_id, company_id, terminal_id)
      REFERENCES public.pos_terminals (tenant_id, company_id, id) ON DELETE RESTRICT,
    CONSTRAINT pos_offline_sales_register_fkey FOREIGN KEY (tenant_id, company_id, register_id)
      REFERENCES public.pos_cash_registers (tenant_id, company_id, id) ON DELETE RESTRICT,
    CONSTRAINT pos_offline_sales_sale_fkey FOREIGN KEY (tenant_id, company_id, sale_id)
      REFERENCES public.pos_sales (tenant_id, company_id, id) ON DELETE RESTRICT
);

COMMENT ON TABLE public.pos_offline_sales IS
  'F5-D6 (ADR-0008 §2.6, §2.8): venda que chegou da fila offline de um aparelho. Única por aparelho e client_sale_id (a mesma chave derivada pos-v2:<deviceId>:<clientSaleId> da venda online). aceita | pendencia_estoque (venda gravada, itens sem baixa, nada negativo) | recusada (sem venda, com o motivo). payload = o corpo recebido, sem dado de cartão; recusada nunca é descartada. late_sync = chegou depois de um fechamento forçado (o fechamento gravado não muda). Só muda na resolução da pendência; nunca apagada.';
COMMENT ON COLUMN public.pos_offline_sales.sold_at IS 'Data/hora da venda declarada pelo aparelho (como chegou); a data de negócio limitada à janela do turno fica em pos_sales.sold_at.';
COMMENT ON COLUMN public.pos_offline_sales.register_id IS 'Turno (pos_cash_registers) em que a venda foi feita — o que ela trouxe, não o aberto agora; nulo quando o turno era desconhecido (recusada).';

CREATE INDEX pos_offline_sales_recent_idx ON public.pos_offline_sales USING btree (tenant_id, company_id, received_at DESC, id DESC);
CREATE INDEX pos_offline_sales_open_idx ON public.pos_offline_sales USING btree (tenant_id, company_id, state, received_at DESC, id DESC)
  WHERE (resolved_at IS NULL AND state <> 'aceita'::text);
CREATE INDEX pos_offline_sales_sale_idx ON public.pos_offline_sales USING btree (tenant_id, company_id, sale_id) WHERE (sale_id IS NOT NULL);

-- Só a resolução muda a linha (pendência → aceita "baixada", ou a marca "estornada"); o resto é o registro do que chegou.
CREATE FUNCTION dz23_private.f5_pos_offline_sales_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.business_unit_id IS DISTINCT FROM OLD.business_unit_id OR NEW.device_id IS DISTINCT FROM OLD.device_id
     OR NEW.client_sale_id IS DISTINCT FROM OLD.client_sale_id OR NEW.terminal_id IS DISTINCT FROM OLD.terminal_id
     OR NEW.register_id IS DISTINCT FROM OLD.register_id OR NEW.sale_id IS DISTINCT FROM OLD.sale_id
     OR NEW.fingerprint IS DISTINCT FROM OLD.fingerprint OR NEW.sold_at IS DISTINCT FROM OLD.sold_at OR NEW.received_at IS DISTINCT FROM OLD.received_at
     OR NEW.reason_code IS DISTINCT FROM OLD.reason_code OR NEW.reason_message IS DISTINCT FROM OLD.reason_message
     OR NEW.conflicts IS DISTINCT FROM OLD.conflicts OR NEW.late_sync IS DISTINCT FROM OLD.late_sync OR NEW.payload IS DISTINCT FROM OLD.payload
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'POS_OFFLINE_SALE_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_POS_OFFLINE_SALE_IMMUTABLE',
      DETAIL = 'O que chegou do aparelho (corpo, datas, estado da chegada, conflitos) não muda; só a resolução da pendência é gravada.';
  END IF;
  IF OLD.resolved_at IS NOT NULL
     OR NOT ((NEW.state = OLD.state AND NEW.resolution IS NOT DISTINCT FROM OLD.resolution AND NEW.resolved_at IS NOT DISTINCT FROM OLD.resolved_at)
          OR (OLD.state = 'pendencia_estoque' AND NEW.resolved_at IS NOT NULL
              AND ((NEW.state = 'aceita' AND NEW.resolution = 'baixada') OR (NEW.state = 'pendencia_estoque' AND NEW.resolution = 'estornada')))) THEN
    RAISE EXCEPTION 'POS_OFFLINE_SALE_TRANSITION_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_POS_OFFLINE_SALE_TRANSITION_INVALID',
      DETAIL = pg_catalog.format('Só a pendência de estoque é resolvida, uma vez (de %s para %s).', OLD.state, NEW.state);
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.f5_pos_offline_sales_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_pos_offline_sales_guard() FROM PUBLIC;

CREATE FUNCTION dz23_private.f5_pos_offline_sales_no_delete() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $reject$
BEGIN
  RAISE EXCEPTION 'POS_OFFLINE_SALE_NO_DELETE' USING ERRCODE = '42501', HINT = 'DZ23_POS_OFFLINE_SALE_NO_DELETE',
    DETAIL = 'Venda offline recebida nunca é apagada (recusada também: o corpo fica para o gerente decidir).';
END;
$reject$;
ALTER FUNCTION dz23_private.f5_pos_offline_sales_no_delete() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_pos_offline_sales_no_delete() FROM PUBLIC;

CREATE TRIGGER trg_pos_offline_sales_guard BEFORE UPDATE ON public.pos_offline_sales
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_pos_offline_sales_guard();
CREATE TRIGGER trg_pos_offline_sales_no_delete BEFORE DELETE ON public.pos_offline_sales
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_pos_offline_sales_no_delete();

ALTER TABLE public.pos_offline_sales ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pos_offline_sales FORCE ROW LEVEL SECURITY;
CREATE POLICY pos_offline_sales_app_select ON public.pos_offline_sales FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))
    AND ((business_unit_id IS NULL) OR ((business_unit_id)::text = ANY (COALESCE(pg_catalog.string_to_array(NULLIF(pg_catalog.current_setting('dz23.business_unit_ids'::text, true), ''::text), ','::text), ARRAY[]::text[])))));
CREATE POLICY pos_offline_sales_app_insert ON public.pos_offline_sales FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))
    AND ((business_unit_id IS NULL) OR ((business_unit_id)::text = ANY (COALESCE(pg_catalog.string_to_array(NULLIF(pg_catalog.current_setting('dz23.business_unit_ids'::text, true), ''::text), ','::text), ARRAY[]::text[])))));
CREATE POLICY pos_offline_sales_app_update ON public.pos_offline_sales FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))
    AND ((business_unit_id IS NULL) OR ((business_unit_id)::text = ANY (COALESCE(pg_catalog.string_to_array(NULLIF(pg_catalog.current_setting('dz23.business_unit_ids'::text, true), ''::text), ','::text), ARRAY[]::text[])))))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))
    AND ((business_unit_id IS NULL) OR ((business_unit_id)::text = ANY (COALESCE(pg_catalog.string_to_array(NULLIF(pg_catalog.current_setting('dz23.business_unit_ids'::text, true), ''::text), ','::text), ARRAY[]::text[])))));
CREATE POLICY pos_offline_sales_migrator ON public.pos_offline_sales TO dz23_migrator USING (true) WITH CHECK (true);

REVOKE ALL ON TABLE public.pos_offline_sales FROM PUBLIC;
REVOKE ALL ON TABLE public.pos_offline_sales FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.pos_offline_sales TO dz23_app;
GRANT UPDATE (state, resolved_at, resolved_by, resolution, updated_at, updated_by) ON TABLE public.pos_offline_sales TO dz23_app;

-- 3. Data real da venda offline ---------------------------------------------------------------------------------------------
ALTER TABLE public.pos_sales ADD COLUMN sold_at timestamp with time zone;
COMMENT ON COLUMN public.pos_sales.sold_at IS
  'F5-D6 (ADR-0008 §2.6, §2.11): data/hora real da venda feita sem internet (a data de negócio: o soldAt do aparelho, limitado à janela do turno quando o relógio diverge). Nula na venda online. created_at é o recebimento no servidor.';

-- 4. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ------------------------------------------------------
DO $f5d6_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_table text;
  v_role text;
  v_privilege text;
  v_column text;
  v_name text;
  v_function pg_catalog.regprocedure;
  v_pair text[];
  v_count bigint;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['public.pos_devices', 'public.pos_offline_sales'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c
                    WHERE c.oid = v_table::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F5_SINCRONIZACAO_OFFLINE_RLS_MISSING:%', v_table;
    END IF;
    SELECT pg_catalog.count(*) INTO v_count FROM pg_catalog.pg_policy AS p WHERE p.polrelid = v_table::pg_catalog.regclass;
    IF v_count <> 4 THEN
      RAISE EXCEPTION 'DZ23_F5_SINCRONIZACAO_OFFLINE_POLICY_MISSING:%:%', v_table, v_count;
    END IF;
    -- Privilégios: sem DELETE/TRUNCATE para ninguém da aplicação; outros papéis sem nada; o app só com o mínimo.
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      FOREACH v_privilege IN ARRAY ARRAY['DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
        IF pg_catalog.has_table_privilege(v_role, v_table, v_privilege) THEN
          RAISE EXCEPTION 'DZ23_F5_SINCRONIZACAO_OFFLINE_PRIVILEGE:%:%:%', v_table, v_role, v_privilege;
        END IF;
      END LOOP;
      IF v_role <> 'dz23_app' THEN
        FOREACH v_privilege IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE'] LOOP
          IF pg_catalog.has_any_column_privilege(v_role, v_table, v_privilege) THEN
            RAISE EXCEPTION 'DZ23_F5_SINCRONIZACAO_OFFLINE_PRIVILEGE:%:%:%', v_table, v_role, v_privilege;
          END IF;
        END LOOP;
      END IF;
    END LOOP;
    IF NOT pg_catalog.has_table_privilege('dz23_app', v_table, 'SELECT') OR NOT pg_catalog.has_table_privilege('dz23_app', v_table, 'INSERT')
       OR pg_catalog.has_table_privilege('dz23_app', v_table, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F5_SINCRONIZACAO_OFFLINE_PRIVILEGE:%:dz23_app:acesso-minimo', v_table;
    END IF;
  END LOOP;
  FOREACH v_column IN ARRAY ARRAY['id', 'tenant_id', 'company_id', 'business_unit_id', 'device_id', 'created_at', 'created_by'] LOOP
    IF pg_catalog.has_column_privilege('dz23_app', 'public.pos_devices', v_column, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F5_SINCRONIZACAO_OFFLINE_PRIVILEGE:dz23_app:pos_devices.%', v_column;
    END IF;
  END LOOP;
  FOREACH v_column IN ARRAY ARRAY['id', 'tenant_id', 'company_id', 'business_unit_id', 'device_id', 'client_sale_id', 'terminal_id', 'register_id', 'sale_id',
    'fingerprint', 'sold_at', 'received_at', 'reason_code', 'reason_message', 'conflicts', 'late_sync', 'payload', 'created_at', 'created_by'] LOOP
    IF pg_catalog.has_column_privilege('dz23_app', 'public.pos_offline_sales', v_column, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F5_SINCRONIZACAO_OFFLINE_PRIVILEGE:dz23_app:pos_offline_sales.%', v_column;
    END IF;
  END LOOP;

  FOREACH v_pair SLICE 1 IN ARRAY ARRAY[
    ARRAY['public.pos_devices', 'trg_pos_devices_scope'], ARRAY['public.pos_devices', 'trg_pos_devices_no_delete'],
    ARRAY['public.pos_offline_sales', 'trg_pos_offline_sales_guard'], ARRAY['public.pos_offline_sales', 'trg_pos_offline_sales_no_delete']] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t
                    WHERE t.tgrelid = v_pair[1]::pg_catalog.regclass AND t.tgname = v_pair[2] AND NOT t.tgisinternal AND t.tgenabled <> 'D') THEN
      RAISE EXCEPTION 'DZ23_F5_SINCRONIZACAO_OFFLINE_TRIGGER_MISSING:%', v_pair[2];
    END IF;
  END LOOP;

  -- Funções: dono dz23_migrator, search_path fixo, nenhuma SECURITY DEFINER, nada para PUBLIC.
  FOREACH v_function IN ARRAY ARRAY[
    'dz23_private.f5_pos_devices_scope()', 'dz23_private.f5_pos_devices_no_delete()',
    'dz23_private.f5_pos_offline_sales_guard()', 'dz23_private.f5_pos_offline_sales_no_delete()'
  ]::pg_catalog.regprocedure[] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function AND p.proowner = v_migrator AND NOT p.prosecdef
         AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
      RAISE EXCEPTION 'DZ23_F5_SINCRONIZACAO_OFFLINE_FUNCTION_UNSAFE:%', v_function;
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function
         AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee <> p.proowner))) THEN
      RAISE EXCEPTION 'DZ23_F5_SINCRONIZACAO_OFFLINE_FUNCTION_UNSAFE:acl:%', v_function;
    END IF;
  END LOOP;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'pos_offline_sales_client_sale_key' AND contype = 'u')
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'pos_devices_device_key' AND contype = 'u')
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'pos_offline_sales_sale_fkey' AND contype = 'f') THEN
    RAISE EXCEPTION 'DZ23_F5_SINCRONIZACAO_OFFLINE_INDEX_MISSING';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute AS attribute
                  WHERE attribute.attrelid = 'public.pos_sales'::pg_catalog.regclass AND attribute.attname = 'sold_at' AND NOT attribute.attisdropped) THEN
    RAISE EXCEPTION 'DZ23_F5_SINCRONIZACAO_OFFLINE_CHECK:%', 'pos_sales.sold_at';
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
    RAISE EXCEPTION 'DZ23_F5_SINCRONIZACAO_OFFLINE_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f5d6_check$;

SET LOCAL search_path TO DEFAULT;
