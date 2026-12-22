-- F5-B5 (ADR-0007 §2.6 (2), §2.9 T1, §2.10; plano: Tarefa B5): inventário com contagem cega e ajuste aprovado. Migração
-- para a frente (expand); roda na transação do motor, como dz23_migrator. Nenhum dado existente muda.
--
-- 1. public.inventory_counts: o documento do inventário (T1 da ordem de travas). Nasce "aberta" com o RETRATO do razão
--    (`snapshot_mark`, o pg_current_snapshot() lido no MESMO comando que tira o saldo do depósito × lote) e vai para
--    "contando" (primeira contagem) → "em_revisao" (contagem encerrada) → "aprovada" (uma única chamada ao razão com os
--    count_adjustment, na mesma transação) ou "cancelada". Estados finais congelados; versão sobe a cada mudança (o previewHash
--    da aprovação cobre id e versão). Chave idempotente da abertura (com a impressão do pedido) e chave da aprovação únicas
--    por empresa; um inventário ativo por depósito (índice único parcial). Os valores reais (falta e sobra) são os que o
--    razão gravou; o valor da prévia é estimado e não é gravado. Nada é apagado (gatilho que recusa até o dono).
-- 2. public.inventory_count_items: as linhas. A linha-base (recount_of nulo) tem o saldo do retrato (`snapshot_qty`) ou 0
--    (item achado na contagem: lote sem saldo na abertura ou lote novo); a contagem (`counted_qty`, quem, quando e a marca
--    do razão naquele instante, `counted_mark`) é gravada UMA vez por linha. Recontar = linha nova com `recount_of` apontando
--    a anterior (uma recontagem por linha). Movimentos "entre o snapshot e a contagem" = transações do razão
--    (`ledger_xact_id`, migração 000370) visíveis na marca da contagem e não na da abertura. Uma linha-base por produto ×
--    lote × lote novo. Nada é apagado; linha só entra em inventário ativo.
-- RLS ENABLE + FORCE por dz23.tenant_id/dz23.company_id; GRANT mínimo ao dz23_app (sem DELETE; UPDATE só nas colunas de
-- estado do inventário e de contagem da linha). Funções SECURITY INVOKER, dono dz23_migrator, search_path=pg_catalog, sem
-- EXECUTE para PUBLIC.
--
-- Tamanho: duas tabelas novas (vazias). Reversão manual: scripts/down/20261213000600_f5_inventario.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f5b5_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_INVENTARIO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.inventory_locations', 'public.inventory_lots', 'public.inventory_stock_movements', 'public.inventory_location_balances'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F5_INVENTARIO_DEPENDENCY_MISSING:%', dependency
        USING HINT = 'A migração 20261213000200 (razão de estoque v2, F5-B1) precisa estar aplicada.';
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'inventory_stock_movements' AND column_name = 'ledger_xact_id') THEN
    RAISE EXCEPTION 'DZ23_F5_INVENTARIO_DEPENDENCY_MISSING:inventory_stock_movements.ledger_xact_id'
      USING HINT = 'A migração 20261213000370 (subtransação do razão, F5-B2) precisa estar aplicada.';
  END IF;
END
$f5b5_role$;

-- 1. Inventários ------------------------------------------------------------------------------------------------------
CREATE TABLE public.inventory_counts (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    location_id uuid NOT NULL,
    status text DEFAULT 'aberta'::text NOT NULL,
    blind boolean NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    product_ids uuid[],
    reason text,
    snapshot_mark pg_catalog.pg_snapshot NOT NULL,
    opened_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    idempotency_key text NOT NULL,
    request_sha256 text NOT NULL,
    closed_at timestamp with time zone,
    closed_by text,
    approved_at timestamp with time zone,
    approved_by text,
    approve_idempotency_key text,
    approve_preview_hash text,
    approved_shortage_cents bigint,
    approved_surplus_cents bigint,
    self_approved boolean,
    cancelled_at timestamp with time zone,
    cancelled_by text,
    cancel_reason text,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT inventory_counts_pkey PRIMARY KEY (id),
    CONSTRAINT inventory_counts_scope_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT inventory_counts_idempotency_key UNIQUE (tenant_id, company_id, idempotency_key),
    CONSTRAINT inventory_counts_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT inventory_counts_status_check CHECK ((status = ANY (ARRAY['aberta'::text, 'contando'::text, 'em_revisao'::text, 'aprovada'::text, 'cancelada'::text]))),
    CONSTRAINT inventory_counts_version_check CHECK ((version >= 1)),
    CONSTRAINT inventory_counts_products_check CHECK (((product_ids IS NULL) OR (pg_catalog.cardinality(product_ids) BETWEEN 1 AND 500))),
    CONSTRAINT inventory_counts_reason_check CHECK (((reason IS NULL) OR ((pg_catalog.btrim(reason) <> ''::text) AND (pg_catalog.char_length(reason) <= 500)))),
    CONSTRAINT inventory_counts_idempotency_check CHECK (((pg_catalog.char_length(idempotency_key) BETWEEN 16 AND 128) AND (request_sha256 ~ '^[0-9a-f]{64}$'::text))),
    CONSTRAINT inventory_counts_closed_check CHECK (
      ((closed_at IS NULL) = (closed_by IS NULL))
      AND ((status <> ALL (ARRAY['aberta'::text, 'contando'::text])) OR (closed_at IS NULL))
      AND ((status <> ALL (ARRAY['em_revisao'::text, 'aprovada'::text])) OR (closed_at IS NOT NULL))
      AND ((closed_by IS NULL) OR (pg_catalog.char_length(closed_by) BETWEEN 1 AND 200))),
    CONSTRAINT inventory_counts_approved_check CHECK (
      ((status = 'aprovada'::text) = (approved_at IS NOT NULL)) AND ((status = 'aprovada'::text) = (approved_by IS NOT NULL))
      AND ((status = 'aprovada'::text) = (approve_idempotency_key IS NOT NULL)) AND ((status = 'aprovada'::text) = (approve_preview_hash IS NOT NULL))
      AND ((status = 'aprovada'::text) = (approved_shortage_cents IS NOT NULL)) AND ((status = 'aprovada'::text) = (approved_surplus_cents IS NOT NULL))
      AND ((status = 'aprovada'::text) = (self_approved IS NOT NULL))
      AND ((approve_idempotency_key IS NULL) OR (pg_catalog.char_length(approve_idempotency_key) BETWEEN 16 AND 128))
      AND ((approve_preview_hash IS NULL) OR (approve_preview_hash ~ '^[0-9a-f]{64}$'::text))
      AND ((approved_shortage_cents IS NULL) OR ((approved_shortage_cents >= 0) AND (approved_shortage_cents <= '9007199254740991'::bigint)))
      AND ((approved_surplus_cents IS NULL) OR ((approved_surplus_cents >= 0) AND (approved_surplus_cents <= '9007199254740991'::bigint)))
      AND ((approved_by IS NULL) OR (pg_catalog.char_length(approved_by) BETWEEN 1 AND 200))),
    CONSTRAINT inventory_counts_cancelled_check CHECK (
      ((status = 'cancelada'::text) = (cancelled_at IS NOT NULL)) AND ((status = 'cancelada'::text) = (cancelled_by IS NOT NULL))
      AND ((status = 'cancelada'::text) = (cancel_reason IS NOT NULL))
      AND ((cancel_reason IS NULL) OR ((pg_catalog.btrim(cancel_reason) <> ''::text) AND (pg_catalog.char_length(cancel_reason) <= 500)))
      AND ((cancelled_by IS NULL) OR (pg_catalog.char_length(cancelled_by) BETWEEN 1 AND 200))),
    CONSTRAINT inventory_counts_actor_check CHECK ((pg_catalog.btrim(created_by) <> ''::text) AND (pg_catalog.char_length(created_by) <= 200)
      AND ((updated_by IS NULL) OR (pg_catalog.char_length(updated_by) BETWEEN 1 AND 200))),
    CONSTRAINT inventory_counts_location_fkey FOREIGN KEY (tenant_id, company_id, location_id)
      REFERENCES public.inventory_locations (tenant_id, company_id, id) ON DELETE RESTRICT
);
COMMENT ON TABLE public.inventory_counts IS
  'F5-B5 (ADR-0007 §2.9 T1, §2.10): inventário de um depósito. aberta → contando → em_revisao → aprovada (um post do razão com os count_adjustment, na mesma transação) | cancelada. Nunca apagado.';
COMMENT ON COLUMN public.inventory_counts.snapshot_mark IS 'Marca do razão na abertura (pg_current_snapshot() do mesmo comando que leu o saldo do retrato). Movimento cuja transação não era visível aqui e é visível na marca da contagem do item é "movimento durante a contagem".';
COMMENT ON COLUMN public.inventory_counts.approved_shortage_cents IS 'Valor REAL que saiu pelas faltas (Σ dos count_adjustment de saída gravados pelo razão). A prévia mostra só o estimado.';
COMMENT ON COLUMN public.inventory_counts.self_approved IS 'Aprovado por quem também contou (permitido só quando a empresa tinha um único usuário com inventory.approve).';
CREATE UNIQUE INDEX inventory_counts_approve_key ON public.inventory_counts USING btree (tenant_id, company_id, approve_idempotency_key)
  WHERE (approve_idempotency_key IS NOT NULL);
CREATE UNIQUE INDEX inventory_counts_one_active_per_location ON public.inventory_counts USING btree (tenant_id, company_id, location_id)
  WHERE (status = ANY (ARRAY['aberta'::text, 'contando'::text, 'em_revisao'::text]));
CREATE INDEX inventory_counts_recent_idx ON public.inventory_counts USING btree (tenant_id, company_id, created_at DESC, id DESC);
CREATE INDEX inventory_counts_location_idx ON public.inventory_counts USING btree (tenant_id, company_id, location_id);

-- 2. Linhas do inventário ---------------------------------------------------------------------------------------------
CREATE TABLE public.inventory_count_items (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    count_id uuid NOT NULL,
    line_key text NOT NULL,
    product_id uuid NOT NULL,
    lot_id uuid,
    new_lot_code text,
    new_lot_expires_on date,
    new_lot_manufactured_on date,
    snapshot_qty numeric(15,3) NOT NULL,
    counted_qty numeric(15,3),
    counted_by text,
    counted_at timestamp with time zone,
    counted_mark pg_catalog.pg_snapshot,
    recount_of uuid,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT inventory_count_items_pkey PRIMARY KEY (id),
    CONSTRAINT inventory_count_items_scope_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT inventory_count_items_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT inventory_count_items_line_key_check CHECK ((pg_catalog.char_length(line_key) BETWEEN 1 AND 200)),
    CONSTRAINT inventory_count_items_snapshot_check CHECK ((snapshot_qty >= (0)::numeric)),
    CONSTRAINT inventory_count_items_counted_check CHECK (((counted_qty IS NULL) OR (counted_qty >= (0)::numeric))),
    CONSTRAINT inventory_count_items_counted_together_check CHECK (
      ((counted_qty IS NULL) = (counted_by IS NULL)) AND ((counted_qty IS NULL) = (counted_at IS NULL)) AND ((counted_qty IS NULL) = (counted_mark IS NULL))
      AND ((counted_by IS NULL) OR (pg_catalog.char_length(counted_by) BETWEEN 1 AND 200))),
    CONSTRAINT inventory_count_items_recount_check CHECK (((recount_of IS NULL) OR (counted_qty IS NOT NULL))),
    CONSTRAINT inventory_count_items_new_lot_check CHECK (((new_lot_code IS NULL) OR (lot_id IS NULL))
      AND ((new_lot_code IS NULL) OR (pg_catalog.char_length(new_lot_code) BETWEEN 1 AND 60))
      AND ((new_lot_code IS NOT NULL) OR ((new_lot_expires_on IS NULL) AND (new_lot_manufactured_on IS NULL)))
      AND ((new_lot_code IS NULL) OR (snapshot_qty = (0)::numeric))),
    CONSTRAINT inventory_count_items_actor_check CHECK ((pg_catalog.btrim(created_by) <> ''::text) AND (pg_catalog.char_length(created_by) <= 200)),
    CONSTRAINT inventory_count_items_count_fkey FOREIGN KEY (tenant_id, company_id, count_id)
      REFERENCES public.inventory_counts (tenant_id, company_id, id) ON DELETE RESTRICT,
    CONSTRAINT inventory_count_items_lot_fkey FOREIGN KEY (tenant_id, company_id, lot_id, product_id)
      REFERENCES public.inventory_lots (tenant_id, company_id, id, product_id) ON DELETE RESTRICT,
    CONSTRAINT inventory_count_items_recount_fkey FOREIGN KEY (tenant_id, company_id, recount_of)
      REFERENCES public.inventory_count_items (tenant_id, company_id, id) ON DELETE RESTRICT
);
COMMENT ON TABLE public.inventory_count_items IS
  'F5-B5: linhas do inventário. A linha-base tem o saldo do retrato (ou 0 para item achado na contagem); a contagem (quem, quando, marca do razão) é gravada uma vez; recontar = linha nova com recount_of. Nunca apagada.';
COMMENT ON COLUMN public.inventory_count_items.counted_mark IS 'Marca do razão (pg_current_snapshot()) no instante em que o item foi contado: a diferença desconta os movimentos entre a marca da abertura e esta.';
CREATE UNIQUE INDEX inventory_count_items_recount_key ON public.inventory_count_items USING btree (tenant_id, company_id, recount_of)
  WHERE (recount_of IS NOT NULL);
CREATE UNIQUE INDEX inventory_count_items_base_line_key ON public.inventory_count_items USING btree (tenant_id, company_id, count_id, line_key)
  WHERE (recount_of IS NULL);
CREATE INDEX inventory_count_items_count_idx ON public.inventory_count_items USING btree (tenant_id, company_id, count_id, product_id);

-- 3. Guardas ------------------------------------------------------------------------------------------------------------
-- Inventário: nasce aberto, versão 1, sem encerramento/aprovação/cancelamento; depois, o pedido é imutável e só as
-- transições do plano, com versão + 1. Recusa até o dono da tabela.
CREATE FUNCTION dz23_private.f5_inventory_counts_guard() RETURNS trigger
    LANGUAGE plpgsql SECURITY INVOKER
    SET search_path TO 'pg_catalog'
    AS $count_guard$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'aberta' OR NEW.version <> 1 OR NEW.closed_at IS NOT NULL OR NEW.approved_at IS NOT NULL OR NEW.cancelled_at IS NOT NULL THEN
      RAISE EXCEPTION 'INVENTORY_COUNT_TRANSITION_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_INVENTORY_COUNT_TRANSITION_INVALID',
        DETAIL = 'Todo inventário nasce aberto, na versão 1.';
    END IF;
    NEW.created_at := pg_catalog.now();
    NEW.opened_at := NEW.created_at;
    NEW.updated_at := NEW.created_at;
    RETURN NEW;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.location_id IS DISTINCT FROM OLD.location_id OR NEW.blind IS DISTINCT FROM OLD.blind OR NEW.product_ids IS DISTINCT FROM OLD.product_ids
     OR NEW.reason IS DISTINCT FROM OLD.reason OR NEW.snapshot_mark::text IS DISTINCT FROM OLD.snapshot_mark::text OR NEW.opened_at IS DISTINCT FROM OLD.opened_at
     OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key OR NEW.request_sha256 IS DISTINCT FROM OLD.request_sha256
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'INVENTORY_COUNT_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_INVENTORY_COUNT_IMMUTABLE',
      DETAIL = 'Depósito, cegueira, recorte, motivo, retrato e pedido de um inventário não mudam: cancele e abra outro.';
  END IF;
  IF NEW.version <> OLD.version + 1
     OR NOT ((OLD.status = 'aberta' AND NEW.status IN ('contando', 'cancelada'))
          OR (OLD.status = 'contando' AND NEW.status IN ('contando', 'em_revisao', 'cancelada'))
          OR (OLD.status = 'em_revisao' AND NEW.status IN ('em_revisao', 'aprovada', 'cancelada'))) THEN
    RAISE EXCEPTION 'INVENTORY_COUNT_TRANSITION_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_INVENTORY_COUNT_TRANSITION_INVALID',
      DETAIL = pg_catalog.format('Transição de %s para %s não permitida (ou versão fora de sequência).', OLD.status, NEW.status);
  END IF;
  IF (OLD.closed_at IS NOT NULL AND (NEW.closed_at IS DISTINCT FROM OLD.closed_at OR NEW.closed_by IS DISTINCT FROM OLD.closed_by)) THEN
    RAISE EXCEPTION 'INVENTORY_COUNT_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_INVENTORY_COUNT_IMMUTABLE',
      DETAIL = 'O encerramento da contagem não muda.';
  END IF;
  IF NEW.closed_at IS NOT NULL AND OLD.closed_at IS NULL THEN
    NEW.closed_at := pg_catalog.now();
  END IF;
  IF NEW.status = 'aprovada' THEN
    NEW.approved_at := pg_catalog.now();
  END IF;
  IF NEW.status = 'cancelada' THEN
    NEW.cancelled_at := pg_catalog.now();
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$count_guard$;
ALTER FUNCTION dz23_private.f5_inventory_counts_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_inventory_counts_guard() FROM PUBLIC;

CREATE FUNCTION dz23_private.f5_inventory_counts_no_delete() RETURNS trigger
    LANGUAGE plpgsql SECURITY INVOKER
    SET search_path TO 'pg_catalog'
    AS $count_no_delete$
BEGIN
  RAISE EXCEPTION 'INVENTORY_COUNT_NO_DELETE' USING ERRCODE = '42501', HINT = 'DZ23_INVENTORY_COUNT_NO_DELETE',
    DETAIL = pg_catalog.format('%s em %s: inventário e linhas são documento do estoque e nunca são apagados (cancele o inventário).', TG_OP, TG_TABLE_NAME);
END;
$count_no_delete$;
ALTER FUNCTION dz23_private.f5_inventory_counts_no_delete() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_inventory_counts_no_delete() FROM PUBLIC;

-- Linha: entra só em inventário ativo; a contagem é gravada UMA vez (nulo → valor) e nada mais muda.
CREATE FUNCTION dz23_private.f5_inventory_count_items_guard() RETURNS trigger
    LANGUAGE plpgsql SECURITY INVOKER
    SET search_path TO 'pg_catalog'
    AS $count_items_guard$
DECLARE
  v_status text;
BEGIN
  SELECT c.status INTO v_status FROM public.inventory_counts AS c
   WHERE c.tenant_id = NEW.tenant_id AND c.company_id = NEW.company_id AND c.id = NEW.count_id;
  IF v_status IS NULL OR v_status NOT IN ('aberta', 'contando', 'em_revisao') THEN
    RAISE EXCEPTION 'INVENTORY_COUNT_ITEM_COUNT_CLOSED' USING ERRCODE = '23514', HINT = 'DZ23_INVENTORY_COUNT_ITEM_COUNT_CLOSED',
      DETAIL = 'Linha de inventário só entra ou é contada enquanto o inventário está aberto, contando ou em revisão.';
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.created_at := pg_catalog.now();
    IF NEW.counted_qty IS NOT NULL THEN
      NEW.counted_at := pg_catalog.now();
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.counted_qty IS NOT NULL OR NEW.counted_qty IS NULL THEN
    RAISE EXCEPTION 'INVENTORY_COUNT_ITEM_ALREADY_COUNTED' USING ERRCODE = '23514', HINT = 'DZ23_INVENTORY_COUNT_ITEM_ALREADY_COUNTED',
      DETAIL = 'A contagem de uma linha é gravada uma vez; para contar de novo, registre uma recontagem.';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.count_id IS DISTINCT FROM OLD.count_id OR NEW.line_key IS DISTINCT FROM OLD.line_key OR NEW.product_id IS DISTINCT FROM OLD.product_id
     OR NEW.lot_id IS DISTINCT FROM OLD.lot_id OR NEW.new_lot_code IS DISTINCT FROM OLD.new_lot_code
     OR NEW.new_lot_expires_on IS DISTINCT FROM OLD.new_lot_expires_on OR NEW.new_lot_manufactured_on IS DISTINCT FROM OLD.new_lot_manufactured_on
     OR NEW.snapshot_qty IS DISTINCT FROM OLD.snapshot_qty OR NEW.recount_of IS DISTINCT FROM OLD.recount_of
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'INVENTORY_COUNT_ITEM_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_INVENTORY_COUNT_ITEM_IMMUTABLE',
      DETAIL = 'Só a contagem da linha é gravada; produto, lote, retrato e recontagem não mudam.';
  END IF;
  NEW.counted_at := pg_catalog.now();
  RETURN NEW;
END;
$count_items_guard$;
ALTER FUNCTION dz23_private.f5_inventory_count_items_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_inventory_count_items_guard() FROM PUBLIC;

CREATE TRIGGER trg_inventory_counts_guard BEFORE INSERT OR UPDATE ON public.inventory_counts
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_inventory_counts_guard();
CREATE TRIGGER trg_inventory_counts_no_delete BEFORE DELETE ON public.inventory_counts
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_inventory_counts_no_delete();
CREATE TRIGGER trg_inventory_counts_no_truncate BEFORE TRUNCATE ON public.inventory_counts
  FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f5_inventory_counts_no_delete();
CREATE TRIGGER trg_inventory_count_items_guard BEFORE INSERT OR UPDATE ON public.inventory_count_items
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_inventory_count_items_guard();
CREATE TRIGGER trg_inventory_count_items_no_delete BEFORE DELETE ON public.inventory_count_items
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_inventory_counts_no_delete();
CREATE TRIGGER trg_inventory_count_items_no_truncate BEFORE TRUNCATE ON public.inventory_count_items
  FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f5_inventory_counts_no_delete();

-- 4. RLS e privilégios ---------------------------------------------------------------------------------------------------
ALTER TABLE public.inventory_counts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_counts FORCE ROW LEVEL SECURITY;
CREATE POLICY inventory_counts_app_select ON public.inventory_counts FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inventory_counts_app_insert ON public.inventory_counts FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inventory_counts_app_update ON public.inventory_counts FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inventory_counts_migrator ON public.inventory_counts TO dz23_migrator USING (true) WITH CHECK (true);

ALTER TABLE public.inventory_count_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_count_items FORCE ROW LEVEL SECURITY;
CREATE POLICY inventory_count_items_app_select ON public.inventory_count_items FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inventory_count_items_app_insert ON public.inventory_count_items FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inventory_count_items_app_update ON public.inventory_count_items FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inventory_count_items_migrator ON public.inventory_count_items TO dz23_migrator USING (true) WITH CHECK (true);

-- Os privilégios padrão do esquema dão SELECT/INSERT/UPDATE/DELETE a dz23_app em tabela nova: tira tudo antes do GRANT
-- mínimo. Sem DELETE; UPDATE só nas colunas de estado do inventário e de contagem da linha (o resto também pelo gatilho).
REVOKE ALL ON TABLE public.inventory_counts FROM PUBLIC;
REVOKE ALL ON TABLE public.inventory_counts FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.inventory_counts TO dz23_app;
GRANT UPDATE (status, version, closed_at, closed_by, approved_at, approved_by, approve_idempotency_key, approve_preview_hash, approved_shortage_cents,
  approved_surplus_cents, self_approved, cancelled_at, cancelled_by, cancel_reason, updated_by) ON TABLE public.inventory_counts TO dz23_app;
REVOKE ALL ON TABLE public.inventory_count_items FROM PUBLIC;
REVOKE ALL ON TABLE public.inventory_count_items FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.inventory_count_items TO dz23_app;
GRANT UPDATE (counted_qty, counted_by, counted_at, counted_mark) ON TABLE public.inventory_count_items TO dz23_app;

-- 5. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ----------------------------------------------
DO $f5b5_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_table text;
  v_role text;
  v_privilege text;
  v_column text;
  v_name text;
  v_function pg_catalog.regprocedure;
  v_trigger text;
  v_count bigint;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['inventory_counts', 'inventory_count_items'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c
                    WHERE c.oid = ('public.' || v_table)::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F5_INVENTARIO_RLS_MISSING:%', v_table;
    END IF;
    SELECT pg_catalog.count(*) INTO v_count FROM pg_catalog.pg_policy AS p WHERE p.polrelid = ('public.' || v_table)::pg_catalog.regclass;
    IF v_count <> 4 OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS p WHERE p.polrelid = ('public.' || v_table)::pg_catalog.regclass AND p.polcmd = 'd') THEN
      RAISE EXCEPTION 'DZ23_F5_INVENTARIO_POLICY_MISSING:%:%', v_table, v_count;
    END IF;
  END LOOP;

  -- Privilégios: sem DELETE/TRUNCATE para ninguém da aplicação; outros papéis sem nada; o app só com o mínimo.
  FOREACH v_table IN ARRAY ARRAY['public.inventory_counts', 'public.inventory_count_items'] LOOP
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      -- Um privilégio por chamada (lista separada por vírgula responde "algum deles", FIX-O9).
      FOREACH v_privilege IN ARRAY ARRAY['DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
        IF pg_catalog.has_table_privilege(v_role, v_table, v_privilege) THEN
          RAISE EXCEPTION 'DZ23_F5_INVENTARIO_PRIVILEGE:%:%:%', v_table, v_role, v_privilege;
        END IF;
      END LOOP;
      IF v_role <> 'dz23_app' THEN
        FOREACH v_privilege IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE'] LOOP
          IF pg_catalog.has_any_column_privilege(v_role, v_table, v_privilege) THEN
            RAISE EXCEPTION 'DZ23_F5_INVENTARIO_PRIVILEGE:%:%:%', v_table, v_role, v_privilege;
          END IF;
        END LOOP;
      END IF;
    END LOOP;
    IF NOT pg_catalog.has_table_privilege('dz23_app', v_table, 'SELECT') OR NOT pg_catalog.has_table_privilege('dz23_app', v_table, 'INSERT')
       OR pg_catalog.has_table_privilege('dz23_app', v_table, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F5_INVENTARIO_PRIVILEGE:dz23_app:%:acesso-minimo', v_table;
    END IF;
  END LOOP;
  FOREACH v_column IN ARRAY ARRAY['id', 'tenant_id', 'company_id', 'location_id', 'blind', 'product_ids', 'reason', 'snapshot_mark', 'opened_at', 'idempotency_key',
    'request_sha256', 'created_at', 'created_by', 'updated_at'] LOOP
    IF pg_catalog.has_column_privilege('dz23_app', 'public.inventory_counts', v_column, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F5_INVENTARIO_PRIVILEGE:dz23_app:inventory_counts.%', v_column;
    END IF;
  END LOOP;
  FOREACH v_column IN ARRAY ARRAY['id', 'tenant_id', 'company_id', 'count_id', 'line_key', 'product_id', 'lot_id', 'new_lot_code', 'new_lot_expires_on',
    'new_lot_manufactured_on', 'snapshot_qty', 'recount_of', 'created_at', 'created_by'] LOOP
    IF pg_catalog.has_column_privilege('dz23_app', 'public.inventory_count_items', v_column, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F5_INVENTARIO_PRIVILEGE:dz23_app:inventory_count_items.%', v_column;
    END IF;
  END LOOP;

  FOREACH v_trigger IN ARRAY ARRAY['inventory_counts:trg_inventory_counts_guard', 'inventory_counts:trg_inventory_counts_no_delete',
    'inventory_counts:trg_inventory_counts_no_truncate', 'inventory_count_items:trg_inventory_count_items_guard',
    'inventory_count_items:trg_inventory_count_items_no_delete', 'inventory_count_items:trg_inventory_count_items_no_truncate'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t
                    WHERE t.tgrelid = ('public.' || pg_catalog.split_part(v_trigger, ':', 1))::pg_catalog.regclass
                      AND t.tgname = pg_catalog.split_part(v_trigger, ':', 2) AND NOT t.tgisinternal AND t.tgenabled <> 'D') THEN
      RAISE EXCEPTION 'DZ23_F5_INVENTARIO_TRIGGER_MISSING:%', v_trigger;
    END IF;
  END LOOP;

  -- Funções novas: dono dz23_migrator, search_path fixo, nenhuma SECURITY DEFINER, nada para PUBLIC.
  FOREACH v_function IN ARRAY ARRAY['dz23_private.f5_inventory_counts_guard()', 'dz23_private.f5_inventory_counts_no_delete()',
    'dz23_private.f5_inventory_count_items_guard()']::pg_catalog.regprocedure[] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function AND p.proowner = v_migrator AND NOT p.prosecdef
         AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
      RAISE EXCEPTION 'DZ23_F5_INVENTARIO_FUNCTION_UNSAFE:%', v_function;
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function
         AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee <> p.proowner))) THEN
      RAISE EXCEPTION 'DZ23_F5_INVENTARIO_FUNCTION_UNSAFE:acl:%', v_function;
    END IF;
  END LOOP;

  FOREACH v_name IN ARRAY ARRAY['inventory_counts_approve_key', 'inventory_counts_one_active_per_location', 'inventory_count_items_recount_key',
    'inventory_count_items_base_line_key'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_indexes WHERE schemaname = 'public' AND indexname = v_name) THEN
      RAISE EXCEPTION 'DZ23_F5_INVENTARIO_INDEX_MISSING:%', v_name;
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'inventory_count_items_lot_fkey' AND contype = 'f')
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'inventory_counts_location_fkey' AND contype = 'f') THEN
    RAISE EXCEPTION 'DZ23_F5_INVENTARIO_INDEX_MISSING:fkey';
  END IF;

  -- Dono (proowner) de TODA função SECURITY DEFINER dos esquemas da aplicação: dz23_migrator.
  v_name := NULL;
  SELECT pg_catalog.format('%I.%I(%s)', n.nspname, p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid))
    INTO v_name
    FROM pg_catalog.pg_proc AS p
    JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
   WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')
     AND p.proowner IS DISTINCT FROM v_migrator
   LIMIT 1;
  IF v_name IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F5_INVENTARIO_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f5b5_check$;

SET LOCAL search_path TO DEFAULT;
