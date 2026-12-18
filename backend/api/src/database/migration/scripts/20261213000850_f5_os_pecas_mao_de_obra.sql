-- F5-E3 (REQ-F5-085, 086, 087): ordem de serviço → peças (ligação item ↔ movimento do razão de estoque) e mão de obra
-- (apontamento do técnico). Migração para a frente; roda na transação do motor, como dz23_migrator. Só acrescenta:
--
--   1. public.service_order_items ganha a chave única (tenant_id, company_id, service_order_id, id) — alvo das FK compostas
--      abaixo (o item é sempre DA MESMA OS). Nenhum dado muda.
--   2. public.service_order_requests: o CHECK de operation ganha as operações da execução (agendar, apontamento e
--      devolução de peça), para a mesma chave de repetição (idempotencyKey) da F5-E1.
--   3. public.service_order_part_movements — só-inserção: cada movimento do razão (consumo, estorno, devolução parcial)
--      ligado à OS e ao item de peça (FK composta para o item DA MESMA OS) e um vínculo por movimento. SEM FK para o razão:
--      nenhuma tabela aponta o razão (inventory_stock_movements é só-inserção e o TRUNCATE dele é recusado pelo gatilho da
--      B1; uma FK mudaria essa recusa e prenderia o down/ da 000200); o movimento é gravado na MESMA transação, pelo post.
--      O valor é o do razão (centavos), nunca calculado aqui.
--   4. public.service_order_labor_entries — apontamento de mão de obra: técnico, início, fim, minutos, valor hora em
--      centavos (da tabela de preço do serviço), total (NBR 5891 de minutos × valor hora ÷ 60, conferido pelo CHECK), item
--      `mao_de_obra` gerado, quem aprovou o cancelamento de um apontamento lançado. EXCLUDE: o mesmo técnico não tem dois
--      apontamentos que se sobrepõem na empresa (apontamento em andamento = [início, ∞)). Gatilho de guarda: chaves
--      imutáveis, estados (em_andamento → lancado | cancelado; lancado → cancelado), nada se apaga, e só se lança com a OS
--      em edição (OS fechada não aceita apontamento novo).
--
-- RLS ENABLE + FORCE nas duas tabelas novas, políticas por dz23.tenant_id/dz23.company_id; REVOKE ALL e GRANT mínimo ao
-- dz23_app (sem DELETE; UPDATE só nas colunas de estado do apontamento). Funções de gatilho SECURITY INVOKER com
-- search_path fixo. Bloco final: falha fechada se faltar ou sobrar algo. Tabelas novas e uma chave em tabela pequena da
-- F5 (OS): lock_timeout curto, sem CONCURRENTLY. Reversão: scripts/down/20261213000850_f5_os_pecas_mao_de_obra.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f5e3_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_OS_EXECUCAO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.service_orders', 'public.service_order_items', 'public.service_order_requests',
                                    'public.inventory_stock_movements', 'public.catalog_items', 'public.appointments'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F5_OS_EXECUCAO_DEPENDENCY_MISSING:%', dependency
        USING HINT = 'As migrações 20261213000200 (razão v2), 20261213000350 (ordens de serviço) e 20261213000400 (agenda) precisam estar aplicadas.';
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_extension WHERE extname = 'btree_gist') THEN
    RAISE EXCEPTION 'DZ23_F5_OS_EXECUCAO_DEPENDENCY_MISSING:%', 'btree_gist';
  END IF;
END
$f5e3_role$;

-- 1. Chave do item da OS (alvo das FK compostas) ---------------------------------------------------------------------

ALTER TABLE public.service_order_items
  ADD CONSTRAINT service_order_items_order_id_key UNIQUE (tenant_id, company_id, service_order_id, id);

-- 2. Operações da execução na chave de repetição ---------------------------------------------------------------------

ALTER TABLE public.service_order_requests DROP CONSTRAINT service_order_requests_operation_check;
ALTER TABLE public.service_order_requests ADD CONSTRAINT service_order_requests_operation_check
  CHECK (operation = ANY (ARRAY['open'::text, 'transition'::text, 'cancel'::text, 'accept'::text, 'photo'::text, 'checklist'::text,
                                'schedule'::text, 'labor_start'::text, 'labor_stop'::text, 'labor_manual'::text, 'labor_cancel'::text,
                                'part_return'::text]));

-- 3. Peças: ligação item ↔ movimento do razão ------------------------------------------------------------------------

CREATE TABLE public.service_order_part_movements (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    service_order_id uuid NOT NULL,
    item_id uuid NOT NULL,
    movement_id uuid NOT NULL,
    product_id uuid NOT NULL,
    kind text NOT NULL,
    qty numeric(15,3) NOT NULL,
    value_cents bigint NOT NULL,
    reason text,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT service_order_part_movements_pkey PRIMARY KEY (id),
    CONSTRAINT service_order_part_movements_movement_key UNIQUE (tenant_id, company_id, movement_id),
    CONSTRAINT service_order_part_movements_order_fkey FOREIGN KEY (tenant_id, company_id, service_order_id) REFERENCES public.service_orders (tenant_id, company_id, id),
    CONSTRAINT service_order_part_movements_item_fkey FOREIGN KEY (tenant_id, company_id, service_order_id, item_id)
      REFERENCES public.service_order_items (tenant_id, company_id, service_order_id, id),
    CONSTRAINT service_order_part_movements_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT service_order_part_movements_kind_check CHECK (kind = ANY (ARRAY['consumo'::text, 'estorno'::text, 'devolucao'::text])),
    CONSTRAINT service_order_part_movements_values_check CHECK ((qty > (0)::numeric) AND (value_cents >= 0)),
    CONSTRAINT service_order_part_movements_reason_check CHECK (((kind = 'devolucao'::text) = (reason IS NOT NULL)) AND ((reason IS NULL) OR (pg_catalog.char_length(reason) BETWEEN 3 AND 500))),
    CONSTRAINT service_order_part_movements_actor_check CHECK (pg_catalog.char_length(created_by) BETWEEN 1 AND 200)
);

COMMENT ON TABLE public.service_order_part_movements IS
  'F5-E3: movimento do razão de estoque (consumo da peça na conclusão, estorno no cancelamento, devolução parcial) ligado à OS e ao item. Só-inserção; o valor é o do razão (ADR-0007 §2.3, §2.5).';

CREATE INDEX service_order_part_movements_order_idx ON public.service_order_part_movements USING btree (tenant_id, company_id, service_order_id, item_id, created_at, id);

-- 4. Mão de obra: apontamento --------------------------------------------------------------------------------------

CREATE TABLE public.service_order_labor_entries (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    service_order_id uuid NOT NULL,
    technician_member_id text NOT NULL,
    service_product_id uuid NOT NULL,
    price_source text NOT NULL,
    source text NOT NULL,
    status text NOT NULL,
    started_at timestamp with time zone NOT NULL,
    ended_at timestamp with time zone,
    minutes integer,
    hourly_rate_cents bigint NOT NULL,
    total_cents bigint,
    item_id uuid,
    cancel_reason text,
    approved_by text,
    approved_at timestamp with time zone,
    version integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT service_order_labor_entries_pkey PRIMARY KEY (id),
    CONSTRAINT service_order_labor_entries_scope_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT service_order_labor_entries_item_key UNIQUE (tenant_id, company_id, item_id),
    CONSTRAINT service_order_labor_entries_order_fkey FOREIGN KEY (tenant_id, company_id, service_order_id) REFERENCES public.service_orders (tenant_id, company_id, id),
    CONSTRAINT service_order_labor_entries_item_fkey FOREIGN KEY (tenant_id, company_id, service_order_id, item_id)
      REFERENCES public.service_order_items (tenant_id, company_id, service_order_id, id),
    CONSTRAINT service_order_labor_entries_service_product_fkey FOREIGN KEY (tenant_id, company_id, service_product_id) REFERENCES public.catalog_items (tenant_id, company_id, id),
    CONSTRAINT service_order_labor_entries_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT service_order_labor_entries_technician_check CHECK ((pg_catalog.char_length(technician_member_id) BETWEEN 1 AND 200) AND (technician_member_id !~ '\s'::text)),
    CONSTRAINT service_order_labor_entries_price_source_check CHECK (price_source = ANY (ARRAY['lista_item'::text, 'lista_percentual'::text, 'variacao'::text, 'item'::text])),
    CONSTRAINT service_order_labor_entries_source_check CHECK (source = ANY (ARRAY['cronometro'::text, 'manual'::text])),
    CONSTRAINT service_order_labor_entries_status_check CHECK (status = ANY (ARRAY['em_andamento'::text, 'lancado'::text, 'cancelado'::text])),
    CONSTRAINT service_order_labor_entries_rate_check CHECK (hourly_rate_cents BETWEEN 0 AND 100000000),
    CONSTRAINT service_order_labor_entries_period_check CHECK ((ended_at IS NULL) OR ((ended_at > started_at) AND ((ended_at - started_at) <= '24:00:00'::interval))),
    -- Em andamento: sem fim, sem minutos, sem total e sem item (só o cronômetro). Manual nasce lançado.
    CONSTRAINT service_order_labor_entries_running_check CHECK ((status <> 'em_andamento'::text)
      OR ((source = 'cronometro'::text) AND (ended_at IS NULL) AND (minutes IS NULL) AND (total_cents IS NULL) AND (item_id IS NULL))),
    -- Lançado: fim, minutos (1 a 1440), total e o item gerado.
    CONSTRAINT service_order_labor_entries_posted_check CHECK ((status <> 'lancado'::text)
      OR ((ended_at IS NOT NULL) AND (minutes BETWEEN 1 AND 1440) AND (total_cents IS NOT NULL) AND (item_id IS NOT NULL))),
    -- Total = NBR 5891 (empate → par) de minutos × valor hora ÷ 60, em inteiros (sem float).
    CONSTRAINT service_order_labor_entries_total_check CHECK ((total_cents IS NULL) OR ((minutes IS NOT NULL) AND (total_cents =
      (((minutes)::bigint * hourly_rate_cents) / 60)
      + (CASE WHEN pg_catalog.mod((minutes)::bigint * hourly_rate_cents, (60)::bigint) > 30
                OR (pg_catalog.mod((minutes)::bigint * hourly_rate_cents, (60)::bigint) = 30
                    AND pg_catalog.mod(((minutes)::bigint * hourly_rate_cents) / 60, (2)::bigint) = 1) THEN 1 ELSE 0 END)))),
    CONSTRAINT service_order_labor_entries_cancel_check CHECK (((status = 'cancelado'::text) = (cancel_reason IS NOT NULL))
      AND ((cancel_reason IS NULL) OR (pg_catalog.char_length(cancel_reason) BETWEEN 3 AND 500))
      AND ((status <> 'cancelado'::text) OR (item_id IS NULL))),
    CONSTRAINT service_order_labor_entries_approval_check CHECK (((approved_by IS NULL) = (approved_at IS NULL))
      AND ((approved_by IS NULL) OR ((status = 'cancelado'::text) AND (pg_catalog.char_length(approved_by) BETWEEN 1 AND 200)))),
    CONSTRAINT service_order_labor_entries_version_check CHECK (version >= 1),
    CONSTRAINT service_order_labor_entries_actor_check CHECK ((pg_catalog.char_length(created_by) BETWEEN 1 AND 200) AND ((updated_by IS NULL) OR (pg_catalog.char_length(updated_by) BETWEEN 1 AND 200))),
    -- O mesmo técnico não aponta dois períodos que se sobrepõem na empresa (o em andamento ocupa [início, ∞)); cancelado
    -- não ocupa. O banco recusa (23P01) inclusive dois apontamentos gravados ao mesmo tempo por duas conexões.
    CONSTRAINT service_order_labor_entries_no_overlap EXCLUDE USING gist (
      tenant_id WITH =, company_id WITH =, technician_member_id WITH =,
      pg_catalog.tstzrange(started_at, COALESCE(ended_at, 'infinity'::timestamp with time zone), '[)'::text) WITH &&)
      WHERE ((status <> 'cancelado'::text))
);

COMMENT ON TABLE public.service_order_labor_entries IS
  'F5-E3: apontamento de mão de obra da OS (cronômetro com o relógio do servidor ou lançamento manual). Total = NBR 5891 de minutos × valor hora ÷ 60 (CHECK); o total vira um item mao_de_obra da OS. Sem sobreposição do mesmo técnico (service_order_labor_entries_no_overlap).';
COMMENT ON COLUMN public.service_order_labor_entries.hourly_rate_cents IS 'F5-E3: valor hora em centavos, da tabela de preço (lista do cliente, senão o preço do serviço no catálogo) no início do apontamento.';

CREATE INDEX service_order_labor_entries_order_idx ON public.service_order_labor_entries USING btree (tenant_id, company_id, service_order_id, started_at, id);

-- 5. Funções de gatilho (SECURITY INVOKER: leem com o papel de quem grava) ----------------------------------------------

CREATE FUNCTION dz23_private.f5_service_order_execution_reject_mutation() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $reject$
BEGIN
  RAISE EXCEPTION 'SERVICE_ORDER_PART_MOVEMENT_APPEND_ONLY:%', TG_TABLE_NAME USING ERRCODE = '42501', HINT = 'DZ23_SERVICE_ORDER_APPEND_ONLY',
    DETAIL = 'A ligação da peça com o movimento do estoque é só-inserção (correção é um movimento novo).';
END;
$reject$;
ALTER FUNCTION dz23_private.f5_service_order_execution_reject_mutation() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_service_order_execution_reject_mutation() FROM PUBLIC;

CREATE FUNCTION dz23_private.f5_service_order_labor_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $labor$
DECLARE
  v_editable constant text[] := ARRAY['aberta', 'agendada', 'em_execucao'];
  v_status text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'SERVICE_ORDER_LABOR_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_SERVICE_ORDER_LABOR_IMMUTABLE',
      DETAIL = 'O apontamento de mão de obra não é apagado; cancele com motivo.';
  END IF;
  SELECT o.status INTO v_status FROM public.service_orders AS o WHERE o.tenant_id = NEW.tenant_id AND o.company_id = NEW.company_id AND o.id = NEW.service_order_id;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status = 'cancelado' OR NEW.version IS DISTINCT FROM 1 OR NEW.approved_by IS NOT NULL OR v_status IS DISTINCT FROM 'em_execucao' THEN
      RAISE EXCEPTION 'SERVICE_ORDER_LABOR_NOT_IN_EXECUTION' USING ERRCODE = '23514', HINT = 'DZ23_SERVICE_ORDER_LABOR_NOT_IN_EXECUTION',
        DETAIL = 'O apontamento só nasce com a ordem de serviço em execução, na versão 1.';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.service_order_id IS DISTINCT FROM OLD.service_order_id OR NEW.technician_member_id IS DISTINCT FROM OLD.technician_member_id
     OR NEW.service_product_id IS DISTINCT FROM OLD.service_product_id OR NEW.price_source IS DISTINCT FROM OLD.price_source
     OR NEW.source IS DISTINCT FROM OLD.source OR NEW.started_at IS DISTINCT FROM OLD.started_at
     OR NEW.hourly_rate_cents IS DISTINCT FROM OLD.hourly_rate_cents OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by OR NEW.version IS DISTINCT FROM OLD.version + 1 THEN
    RAISE EXCEPTION 'SERVICE_ORDER_LABOR_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_SERVICE_ORDER_LABOR_IMMUTABLE',
      DETAIL = 'Técnico, serviço, início, valor hora e quem lançou não mudam; toda mudança sobe a versão em 1.';
  END IF;
  -- em_andamento → lancado | cancelado; lancado → cancelado; cancelado é final.
  IF NOT ((OLD.status = 'em_andamento' AND NEW.status = ANY (ARRAY['lancado', 'cancelado']))
          OR (OLD.status = 'lancado' AND NEW.status = 'cancelado')) THEN
    RAISE EXCEPTION 'SERVICE_ORDER_LABOR_INVALID_TRANSITION' USING ERRCODE = '23514', HINT = 'DZ23_SERVICE_ORDER_LABOR_INVALID_TRANSITION',
      DETAIL = pg_catalog.format('O apontamento não passa de %s para %s.', OLD.status, NEW.status);
  END IF;
  -- Lançar (gera o item) e cancelar um lançado (tira o item) só com a OS em edição; o cronômetro em andamento pode ser
  -- cancelado em qualquer estado da OS (o cancelamento da OS encerra o que estava correndo).
  IF (NEW.status = 'lancado' OR OLD.status = 'lancado') AND NOT (v_status = ANY (v_editable)) THEN
    RAISE EXCEPTION 'SERVICE_ORDER_NOT_EDITABLE' USING ERRCODE = '23514', HINT = 'DZ23_SERVICE_ORDER_NOT_EDITABLE',
      DETAIL = 'O apontamento lançado só muda com a ordem de serviço em edição.';
  END IF;
  RETURN NEW;
END;
$labor$;
ALTER FUNCTION dz23_private.f5_service_order_labor_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_service_order_labor_guard() FROM PUBLIC;

-- 6. Gatilhos ---------------------------------------------------------------------------------------------------------

CREATE TRIGGER trg_service_order_part_movements_append_only BEFORE UPDATE OR DELETE ON public.service_order_part_movements
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_service_order_execution_reject_mutation();
CREATE TRIGGER trg_service_order_part_movements_no_truncate BEFORE TRUNCATE ON public.service_order_part_movements
  FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f5_service_order_execution_reject_mutation();
CREATE TRIGGER trg_service_order_labor_entries_guard BEFORE INSERT OR UPDATE OR DELETE ON public.service_order_labor_entries
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_service_order_labor_guard();
CREATE TRIGGER trg_service_order_labor_entries_no_truncate BEFORE TRUNCATE ON public.service_order_labor_entries
  FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f5_service_order_execution_reject_mutation();

-- 7. RLS e privilégios ------------------------------------------------------------------------------------------------

ALTER TABLE public.service_order_part_movements ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.service_order_part_movements FORCE ROW LEVEL SECURITY;
CREATE POLICY service_order_part_movements_app_select ON public.service_order_part_movements FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY service_order_part_movements_app_insert ON public.service_order_part_movements FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY service_order_part_movements_migrator ON public.service_order_part_movements TO dz23_migrator USING (true) WITH CHECK (true);

ALTER TABLE public.service_order_labor_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.service_order_labor_entries FORCE ROW LEVEL SECURITY;
CREATE POLICY service_order_labor_entries_app_select ON public.service_order_labor_entries FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY service_order_labor_entries_app_insert ON public.service_order_labor_entries FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY service_order_labor_entries_app_update ON public.service_order_labor_entries FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY service_order_labor_entries_migrator ON public.service_order_labor_entries TO dz23_migrator USING (true) WITH CHECK (true);

-- Os privilégios padrão do esquema dão SELECT/INSERT/UPDATE/DELETE a dz23_app em tabela nova: tira tudo antes do GRANT mínimo.
REVOKE ALL ON TABLE public.service_order_part_movements FROM PUBLIC;
REVOKE ALL ON TABLE public.service_order_part_movements FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.service_order_part_movements TO dz23_app;
REVOKE ALL ON TABLE public.service_order_labor_entries FROM PUBLIC;
REVOKE ALL ON TABLE public.service_order_labor_entries FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.service_order_labor_entries TO dz23_app;
GRANT UPDATE (status, ended_at, minutes, total_cents, item_id, cancel_reason, approved_by, approved_at, version, updated_at, updated_by)
  ON TABLE public.service_order_labor_entries TO dz23_app;

-- 8. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ------------------------------------------------
DO $f5e3_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_tables constant text[] := ARRAY['service_order_part_movements', 'service_order_labor_entries'];
  v_functions constant text[] := ARRAY['dz23_private.f5_service_order_execution_reject_mutation()', 'dz23_private.f5_service_order_labor_guard()'];
  v_table text;
  v_relation pg_catalog.regclass;
  v_policies text[];
  v_role text;
  v_privilege text;
  v_function text;
  v_definer text;
BEGIN
  FOREACH v_table IN ARRAY v_tables LOOP
    v_relation := pg_catalog.to_regclass('public.' || v_table);
    IF v_relation IS NULL OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c WHERE c.oid = v_relation AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F5_OS_EXECUCAO_RLS_MISSING:%', v_table;
    END IF;
    v_policies := ARRAY[v_table || '_app_select', v_table || '_app_insert', v_table || '_migrator'];
    IF v_table = 'service_order_labor_entries' THEN
      v_policies := v_policies || (v_table || '_app_update');
    END IF;
    IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p WHERE p.polrelid = v_relation AND p.polname = ANY (v_policies)) <> pg_catalog.cardinality(v_policies)
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS p WHERE p.polrelid = v_relation AND NOT (p.polname = ANY (v_policies))) THEN
      RAISE EXCEPTION 'DZ23_F5_OS_EXECUCAO_POLICY_MISSING:%', v_table;
    END IF;
    -- Um privilégio por vez (a lista com vírgula aceita QUALQUER um, lição F4-FIX-O8).
    FOREACH v_privilege IN ARRAY ARRAY['SELECT', 'INSERT'] LOOP
      IF NOT pg_catalog.has_table_privilege('dz23_app', v_relation, v_privilege) THEN
        RAISE EXCEPTION 'DZ23_F5_OS_EXECUCAO_PRIVILEGE:dz23_app:%:%', v_table, v_privilege;
      END IF;
    END LOOP;
    FOREACH v_privilege IN ARRAY ARRAY['UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF pg_catalog.has_table_privilege('dz23_app', v_relation, v_privilege) THEN
        RAISE EXCEPTION 'DZ23_F5_OS_EXECUCAO_PRIVILEGE:dz23_app:%:%', v_table, v_privilege;
      END IF;
    END LOOP;
    FOREACH v_role IN ARRAY ARRAY['dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(v_role, v_relation, 'SELECT') OR pg_catalog.has_table_privilege(v_role, v_relation, 'INSERT')
         OR pg_catalog.has_table_privilege(v_role, v_relation, 'UPDATE') OR pg_catalog.has_table_privilege(v_role, v_relation, 'DELETE')
         OR pg_catalog.has_table_privilege(v_role, v_relation, 'TRUNCATE') OR pg_catalog.has_any_column_privilege(v_role, v_relation, 'SELECT')
         OR pg_catalog.has_any_column_privilege(v_role, v_relation, 'UPDATE') THEN
        RAISE EXCEPTION 'DZ23_F5_OS_EXECUCAO_PRIVILEGE:%:%', v_role, v_table;
      END IF;
    END LOOP;
  END LOOP;
  -- Só as colunas de estado do apontamento; nada na ligação de peças.
  IF NOT pg_catalog.has_column_privilege('dz23_app', 'public.service_order_labor_entries', 'status', 'UPDATE')
     OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.service_order_labor_entries', 'item_id', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.service_order_labor_entries', 'hourly_rate_cents', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.service_order_labor_entries', 'started_at', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.service_order_labor_entries', 'technician_member_id', 'UPDATE')
     OR pg_catalog.has_any_column_privilege('dz23_app', 'public.service_order_part_movements', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F5_OS_EXECUCAO_PRIVILEGE:dz23_app:colunas';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
       WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
         AND (t.tgrelid, t.tgname) IN (
           ('public.service_order_part_movements'::pg_catalog.regclass, 'trg_service_order_part_movements_append_only'),
           ('public.service_order_part_movements'::pg_catalog.regclass, 'trg_service_order_part_movements_no_truncate'),
           ('public.service_order_labor_entries'::pg_catalog.regclass, 'trg_service_order_labor_entries_guard'),
           ('public.service_order_labor_entries'::pg_catalog.regclass, 'trg_service_order_labor_entries_no_truncate'))) <> 4 THEN
    RAISE EXCEPTION 'DZ23_F5_OS_EXECUCAO_TRIGGER_MISSING';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'service_order_labor_entries_no_overlap' AND contype = 'x')
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'service_order_items_order_id_key' AND contype = 'u')
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'service_order_requests_operation_check'
                      AND pg_catalog.pg_get_constraintdef(oid) LIKE '%part_return%') THEN
    RAISE EXCEPTION 'DZ23_F5_OS_EXECUCAO_CONSTRAINT_MISSING';
  END IF;
  FOREACH v_function IN ARRAY v_functions LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = pg_catalog.to_regprocedure(v_function) AND p.proowner = v_migrator AND NOT p.prosecdef
         AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
      RAISE EXCEPTION 'DZ23_F5_OS_EXECUCAO_FUNCTION_UNSAFE:%', v_function;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p
                WHERE p.oid = pg_catalog.to_regprocedure(v_function)
                  AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0 OR acl.grantee <> p.proowner))) THEN
      RAISE EXCEPTION 'DZ23_F5_OS_EXECUCAO_FUNCTION_UNSAFE:acl:%', v_function;
    END IF;
  END LOOP;
  -- Toda função com privilégio de dono nos esquemas da aplicação continua com dono dz23_migrator.
  SELECT pg_catalog.format('%I.%I(%s)', n.nspname, p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid))
    INTO v_definer
    FROM pg_catalog.pg_proc AS p
    JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
   WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')
     AND p.proowner IS DISTINCT FROM v_migrator
   LIMIT 1;
  IF v_definer IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F5_OS_EXECUCAO_DEFINER_OWNER:%', v_definer;
  END IF;
END
$f5e3_check$;

SET LOCAL search_path TO DEFAULT;
