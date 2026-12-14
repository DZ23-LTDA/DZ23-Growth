-- F5-B4 (ADR-0007 §2.8, §2.9 (e), §2.10; plano: Tarefa B4): transferência entre depósitos e chave de idempotência do
-- bloqueio. Migração para a frente (expand); roda na transação do motor, como dz23_migrator. Nenhum dado existente muda.
--
-- 1. public.inventory_transfers: o documento da transferência (T1 da ordem de travas). Nasce "rascunho" com depósito de
--    origem e destino (diferentes, da mesma empresa) e vai para "concluida" (uma única chamada ao razão com transfer_out e
--    transfer_in pareados por linha, na MESMA transação) ou "cancelada". Estados finais congelados; versão sobe a cada
--    mudança (o previewHash da confirmação cobre id e versão). Chave idempotente da criação única por empresa (com a
--    impressão do pedido) e chave da conclusão única por empresa. O valor transferido real (completed_value_cents) é o que
--    o razão gravou na saída; o valor da prévia é estimado e não é gravado. Nada é apagado (gatilho que recusa até o dono).
-- 2. public.inventory_transfer_items: as linhas (produto, lote ou FEFO na conclusão, quantidade numeric(15,3) > 0), uma por
--    (produto, lote) e até 200 por transferência. Só-inserção (gatilho próprio, f5_inventory_transfer_items_reject: sem
--    depender de função da F5-B1, o down/ da B1 continua rodando sem passar por esta migração).
-- 3. public.inventory_blocks ganha idempotency_key e request_sha256 (nulos nas linhas que já existem): POST de bloqueio e da
--    liberação com a mesma chave e o mesmo corpo devolve o gravado; outro corpo → 409 no serviço. Índice único parcial.
--    O reservado e o bloqueado do saldo por depósito × lote continuam gravados pelo serviço de reservas/bloqueios (T2 → T5,
--    ADR-0007 §2.8), nunca o "em mãos" (só o razão).
-- RLS ENABLE + FORCE por dz23.tenant_id/dz23.company_id; GRANT mínimo ao dz23_app (sem DELETE; UPDATE só nas colunas de
-- estado da transferência). Funções SECURITY INVOKER, dono dz23_migrator, search_path=pg_catalog, sem EXECUTE para PUBLIC.
--
-- Tamanho: duas tabelas novas (vazias) e, em inventory_blocks (tabela nova da F5-B1, poucas linhas), duas colunas nulas,
-- um CHECK e um índice único parcial — ACCESS EXCLUSIVE curto (lock_timeout 5s). Reversão manual:
-- scripts/down/20261213000550_f5_transferencias.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f5b4_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_TRANSFERENCIAS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.inventory_locations', 'public.inventory_lots', 'public.inventory_item_stock', 'public.inventory_blocks',
    'public.inventory_reservations', 'public.inventory_location_balances'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F5_TRANSFERENCIAS_DEPENDENCY_MISSING:%', dependency
        USING HINT = 'A migração 20261213000200 (razão de estoque v2, F5-B1) precisa estar aplicada.';
    END IF;
  END LOOP;
END
$f5b4_role$;

-- 1. Transferências ----------------------------------------------------------------------------------------------------
CREATE TABLE public.inventory_transfers (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    from_location_id uuid NOT NULL,
    to_location_id uuid NOT NULL,
    status text DEFAULT 'rascunho'::text NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    reason text,
    idempotency_key text NOT NULL,
    request_sha256 text NOT NULL,
    completed_at timestamp with time zone,
    completed_by text,
    complete_idempotency_key text,
    completed_value_cents bigint,
    cancelled_at timestamp with time zone,
    cancelled_by text,
    cancel_reason text,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT inventory_transfers_pkey PRIMARY KEY (id),
    CONSTRAINT inventory_transfers_scope_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT inventory_transfers_idempotency_key UNIQUE (tenant_id, company_id, idempotency_key),
    CONSTRAINT inventory_transfers_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT inventory_transfers_status_check CHECK ((status = ANY (ARRAY['rascunho'::text, 'concluida'::text, 'cancelada'::text]))),
    CONSTRAINT inventory_transfers_locations_check CHECK ((from_location_id <> to_location_id)),
    CONSTRAINT inventory_transfers_version_check CHECK ((version >= 1)),
    CONSTRAINT inventory_transfers_reason_check CHECK (((reason IS NULL) OR ((pg_catalog.btrim(reason) <> ''::text) AND (pg_catalog.char_length(reason) <= 500)))),
    CONSTRAINT inventory_transfers_idempotency_check CHECK (((pg_catalog.char_length(idempotency_key) BETWEEN 16 AND 128) AND (request_sha256 ~ '^[0-9a-f]{64}$'::text))),
    CONSTRAINT inventory_transfers_completed_check CHECK (
      ((status = 'concluida'::text) = (completed_at IS NOT NULL)) AND ((status = 'concluida'::text) = (completed_by IS NOT NULL))
      AND ((status = 'concluida'::text) = (complete_idempotency_key IS NOT NULL)) AND ((status = 'concluida'::text) = (completed_value_cents IS NOT NULL))
      AND ((complete_idempotency_key IS NULL) OR (pg_catalog.char_length(complete_idempotency_key) BETWEEN 16 AND 128))
      AND ((completed_value_cents IS NULL) OR ((completed_value_cents >= 0) AND (completed_value_cents <= '9007199254740991'::bigint)))
      AND ((completed_by IS NULL) OR (pg_catalog.char_length(completed_by) BETWEEN 1 AND 200))),
    CONSTRAINT inventory_transfers_cancelled_check CHECK (
      ((status = 'cancelada'::text) = (cancelled_at IS NOT NULL)) AND ((status = 'cancelada'::text) = (cancelled_by IS NOT NULL))
      AND ((status = 'cancelada'::text) = (cancel_reason IS NOT NULL))
      AND ((cancel_reason IS NULL) OR ((pg_catalog.btrim(cancel_reason) <> ''::text) AND (pg_catalog.char_length(cancel_reason) <= 500)))
      AND ((cancelled_by IS NULL) OR (pg_catalog.char_length(cancelled_by) BETWEEN 1 AND 200))),
    CONSTRAINT inventory_transfers_actor_check CHECK ((pg_catalog.btrim(created_by) <> ''::text) AND (pg_catalog.char_length(created_by) <= 200)
      AND ((updated_by IS NULL) OR (pg_catalog.char_length(updated_by) BETWEEN 1 AND 200))),
    CONSTRAINT inventory_transfers_from_location_fkey FOREIGN KEY (tenant_id, company_id, from_location_id)
      REFERENCES public.inventory_locations (tenant_id, company_id, id) ON DELETE RESTRICT,
    CONSTRAINT inventory_transfers_to_location_fkey FOREIGN KEY (tenant_id, company_id, to_location_id)
      REFERENCES public.inventory_locations (tenant_id, company_id, id) ON DELETE RESTRICT
);
COMMENT ON TABLE public.inventory_transfers IS
  'F5-B4 (ADR-0007 §2.9 (e)): transferência entre depósitos. rascunho → concluida (um post do razão com transfer_out e transfer_in pareados por linha, na mesma transação) | cancelada. T1 da ordem de travas. Nunca apagada.';
COMMENT ON COLUMN public.inventory_transfers.completed_value_cents IS 'Valor real que saiu da origem (Σ transfer_out gravados pelo razão) = valor que entrou no destino. A prévia mostra só o valor estimado.';
COMMENT ON COLUMN public.inventory_transfers.version IS 'Sobe a cada mudança de estado; o previewHash da conclusão cobre id, versão, depósitos e linhas (o valor estimado fica fora).';
CREATE UNIQUE INDEX inventory_transfers_complete_key ON public.inventory_transfers USING btree (tenant_id, company_id, complete_idempotency_key)
  WHERE (complete_idempotency_key IS NOT NULL);
CREATE INDEX inventory_transfers_recent_idx ON public.inventory_transfers USING btree (tenant_id, company_id, created_at DESC, id DESC);
CREATE INDEX inventory_transfers_from_location_idx ON public.inventory_transfers USING btree (tenant_id, company_id, from_location_id);
CREATE INDEX inventory_transfers_to_location_idx ON public.inventory_transfers USING btree (tenant_id, company_id, to_location_id);

-- 2. Linhas da transferência (só-inserção) ----------------------------------------------------------------------------
CREATE TABLE public.inventory_transfer_items (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    transfer_id uuid NOT NULL,
    line_no integer NOT NULL,
    product_id uuid NOT NULL,
    lot_id uuid,
    quantity numeric(15,3) NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT inventory_transfer_items_pkey PRIMARY KEY (id),
    CONSTRAINT inventory_transfer_items_scope_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT inventory_transfer_items_line_key UNIQUE (tenant_id, company_id, transfer_id, line_no),
    CONSTRAINT inventory_transfer_items_product_lot_key UNIQUE NULLS NOT DISTINCT (tenant_id, company_id, transfer_id, product_id, lot_id),
    CONSTRAINT inventory_transfer_items_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT inventory_transfer_items_line_check CHECK ((line_no BETWEEN 1 AND 200)),
    CONSTRAINT inventory_transfer_items_quantity_check CHECK ((quantity > (0)::numeric)),
    CONSTRAINT inventory_transfer_items_actor_check CHECK ((pg_catalog.btrim(created_by) <> ''::text) AND (pg_catalog.char_length(created_by) <= 200)),
    CONSTRAINT inventory_transfer_items_transfer_fkey FOREIGN KEY (tenant_id, company_id, transfer_id)
      REFERENCES public.inventory_transfers (tenant_id, company_id, id) ON DELETE RESTRICT,
    CONSTRAINT inventory_transfer_items_product_fkey FOREIGN KEY (tenant_id, company_id, product_id)
      REFERENCES public.inventory_item_stock (tenant_id, company_id, product_id) ON DELETE RESTRICT,
    CONSTRAINT inventory_transfer_items_lot_fkey FOREIGN KEY (tenant_id, company_id, lot_id, product_id)
      REFERENCES public.inventory_lots (tenant_id, company_id, id, product_id) ON DELETE RESTRICT
);
COMMENT ON TABLE public.inventory_transfer_items IS
  'F5-B4: linhas da transferência (produto, lote — nulo em produto com lote = FEFO na conclusão — e quantidade). Só-inserção; o movimento do razão aponta a linha (origin_line_id).';

-- 3. Bloqueio: chave de idempotência do POST (criar e liberar) ------------------------------------------------------
ALTER TABLE public.inventory_blocks
  ADD COLUMN idempotency_key text,
  ADD COLUMN request_sha256 text;
ALTER TABLE public.inventory_blocks
  -- FIX-F5-O3 (B5): chave E hash juntos (antes, chave sem hash passava: `NULL ~ …` é NULL e o CHECK aceita NULL).
  ADD CONSTRAINT inventory_blocks_idempotency_check CHECK ((((idempotency_key IS NULL) AND (request_sha256 IS NULL))
    OR ((idempotency_key IS NOT NULL) AND (request_sha256 IS NOT NULL)
        AND (pg_catalog.char_length(idempotency_key) BETWEEN 16 AND 128) AND (request_sha256 ~ '^[0-9a-f]{64}$'::text))));
COMMENT ON COLUMN public.inventory_blocks.idempotency_key IS 'F5-B4: chave do POST que gravou a linha (bloqueio ou liberação); mesma chave e mesmo corpo devolve o gravado.';
COMMENT ON COLUMN public.inventory_blocks.request_sha256 IS 'F5-B4: impressão (SHA-256) do corpo normalizado do POST; outra impressão com a mesma chave → 409.';
CREATE UNIQUE INDEX inventory_blocks_idempotency_key ON public.inventory_blocks USING btree (tenant_id, company_id, idempotency_key)
  WHERE (idempotency_key IS NOT NULL);

-- 4. Guardas ------------------------------------------------------------------------------------------------------------
-- Na inserção: nasce rascunho, versão 1, sem conclusão nem cancelamento. Na alteração: chave e pedido imutáveis, só
-- rascunho → concluida | cancelada, versão + 1. Recusa até o dono da tabela.
CREATE FUNCTION dz23_private.f5_inventory_transfers_guard() RETURNS trigger
    LANGUAGE plpgsql SECURITY INVOKER
    SET search_path TO 'pg_catalog'
    AS $transfer_guard$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'rascunho' OR NEW.version <> 1 OR NEW.completed_at IS NOT NULL OR NEW.cancelled_at IS NOT NULL THEN
      RAISE EXCEPTION 'INVENTORY_TRANSFER_TRANSITION_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_INVENTORY_TRANSFER_TRANSITION_INVALID',
        DETAIL = 'Toda transferência nasce em rascunho, na versão 1.';
    END IF;
    NEW.created_at := pg_catalog.now();
    NEW.updated_at := NEW.created_at;
    RETURN NEW;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.from_location_id IS DISTINCT FROM OLD.from_location_id OR NEW.to_location_id IS DISTINCT FROM OLD.to_location_id
     OR NEW.reason IS DISTINCT FROM OLD.reason OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
     OR NEW.request_sha256 IS DISTINCT FROM OLD.request_sha256 OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'INVENTORY_TRANSFER_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_INVENTORY_TRANSFER_IMMUTABLE',
      DETAIL = 'Depósitos, motivo e pedido de uma transferência não mudam: cancele e crie outra.';
  END IF;
  IF OLD.status <> 'rascunho' OR NEW.status NOT IN ('concluida', 'cancelada') OR NEW.version <> OLD.version + 1 THEN
    RAISE EXCEPTION 'INVENTORY_TRANSFER_TRANSITION_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_INVENTORY_TRANSFER_TRANSITION_INVALID',
      DETAIL = pg_catalog.format('Transição de %s para %s não permitida (ou versão fora de sequência).', OLD.status, NEW.status);
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$transfer_guard$;
ALTER FUNCTION dz23_private.f5_inventory_transfers_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_inventory_transfers_guard() FROM PUBLIC;

CREATE FUNCTION dz23_private.f5_inventory_transfers_no_delete() RETURNS trigger
    LANGUAGE plpgsql SECURITY INVOKER
    SET search_path TO 'pg_catalog'
    AS $transfer_no_delete$
BEGIN
  RAISE EXCEPTION 'INVENTORY_TRANSFER_NO_DELETE' USING ERRCODE = '42501', HINT = 'DZ23_INVENTORY_TRANSFER_NO_DELETE',
    DETAIL = 'Transferência é documento do estoque: nunca é apagada (cancele o rascunho ou faça a transferência inversa).';
END;
$transfer_no_delete$;
ALTER FUNCTION dz23_private.f5_inventory_transfers_no_delete() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_inventory_transfers_no_delete() FROM PUBLIC;

CREATE FUNCTION dz23_private.f5_inventory_transfer_items_reject() RETURNS trigger
    LANGUAGE plpgsql SECURITY INVOKER
    SET search_path TO 'pg_catalog'
    AS $transfer_items_reject$
BEGIN
  RAISE EXCEPTION 'INVENTORY_TRANSFER_ITEM_APPEND_ONLY' USING ERRCODE = '42501', HINT = 'DZ23_INVENTORY_TRANSFER_ITEM_APPEND_ONLY',
    DETAIL = pg_catalog.format('%s em %s: as linhas da transferência só recebem inserção; cancele o rascunho e crie outra.', TG_OP, TG_TABLE_NAME);
END;
$transfer_items_reject$;
ALTER FUNCTION dz23_private.f5_inventory_transfer_items_reject() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_inventory_transfer_items_reject() FROM PUBLIC;

CREATE TRIGGER trg_inventory_transfers_guard BEFORE INSERT OR UPDATE ON public.inventory_transfers
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_inventory_transfers_guard();
CREATE TRIGGER trg_inventory_transfers_no_delete BEFORE DELETE ON public.inventory_transfers
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_inventory_transfers_no_delete();
CREATE TRIGGER trg_inventory_transfers_no_truncate BEFORE TRUNCATE ON public.inventory_transfers
  FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f5_inventory_transfers_no_delete();
CREATE TRIGGER trg_inventory_transfer_items_append_only BEFORE UPDATE OR DELETE ON public.inventory_transfer_items
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_inventory_transfer_items_reject();
CREATE TRIGGER trg_inventory_transfer_items_no_truncate BEFORE TRUNCATE ON public.inventory_transfer_items
  FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f5_inventory_transfer_items_reject();

-- 5. RLS e privilégios ---------------------------------------------------------------------------------------------------
ALTER TABLE public.inventory_transfers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_transfers FORCE ROW LEVEL SECURITY;
CREATE POLICY inventory_transfers_app_select ON public.inventory_transfers FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inventory_transfers_app_insert ON public.inventory_transfers FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inventory_transfers_app_update ON public.inventory_transfers FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inventory_transfers_migrator ON public.inventory_transfers TO dz23_migrator USING (true) WITH CHECK (true);

ALTER TABLE public.inventory_transfer_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_transfer_items FORCE ROW LEVEL SECURITY;
CREATE POLICY inventory_transfer_items_app_select ON public.inventory_transfer_items FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inventory_transfer_items_app_insert ON public.inventory_transfer_items FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inventory_transfer_items_migrator ON public.inventory_transfer_items TO dz23_migrator USING (true) WITH CHECK (true);

-- Os privilégios padrão do esquema dão SELECT/INSERT/UPDATE/DELETE a dz23_app em tabela nova: tira tudo antes do GRANT
-- mínimo. Sem DELETE; na transferência, UPDATE só nas colunas de estado (o resto é imutável também pelo gatilho).
REVOKE ALL ON TABLE public.inventory_transfers FROM PUBLIC;
REVOKE ALL ON TABLE public.inventory_transfers FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.inventory_transfers TO dz23_app;
GRANT UPDATE (status, version, completed_at, completed_by, complete_idempotency_key, completed_value_cents, cancelled_at, cancelled_by, cancel_reason,
  updated_by) ON TABLE public.inventory_transfers TO dz23_app;
REVOKE ALL ON TABLE public.inventory_transfer_items FROM PUBLIC;
REVOKE ALL ON TABLE public.inventory_transfer_items FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.inventory_transfer_items TO dz23_app;

-- 6. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ----------------------------------------------
DO $f5b4_check$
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
  FOREACH v_table IN ARRAY ARRAY['inventory_transfers', 'inventory_transfer_items'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c
                    WHERE c.oid = ('public.' || v_table)::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F5_TRANSFERENCIAS_RLS_MISSING:%', v_table;
    END IF;
  END LOOP;
  SELECT pg_catalog.count(*) INTO v_count FROM pg_catalog.pg_policy AS p WHERE p.polrelid = 'public.inventory_transfers'::pg_catalog.regclass;
  IF v_count <> 4 THEN
    RAISE EXCEPTION 'DZ23_F5_TRANSFERENCIAS_POLICY_MISSING:inventory_transfers:%', v_count;
  END IF;
  SELECT pg_catalog.count(*) INTO v_count FROM pg_catalog.pg_policy AS p WHERE p.polrelid = 'public.inventory_transfer_items'::pg_catalog.regclass;
  IF v_count <> 3 OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS p WHERE p.polrelid = 'public.inventory_transfer_items'::pg_catalog.regclass AND p.polcmd = 'w') THEN
    RAISE EXCEPTION 'DZ23_F5_TRANSFERENCIAS_POLICY_MISSING:inventory_transfer_items:%', v_count;
  END IF;

  -- Privilégios: sem DELETE/TRUNCATE para ninguém da aplicação; outros papéis sem nada; o app só com o mínimo.
  FOREACH v_table IN ARRAY ARRAY['public.inventory_transfers', 'public.inventory_transfer_items'] LOOP
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      -- Um privilégio por chamada (lista separada por vírgula responde "algum deles", FIX-O9).
      FOREACH v_privilege IN ARRAY ARRAY['DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
        IF pg_catalog.has_table_privilege(v_role, v_table, v_privilege) THEN
          RAISE EXCEPTION 'DZ23_F5_TRANSFERENCIAS_PRIVILEGE:%:%:%', v_table, v_role, v_privilege;
        END IF;
      END LOOP;
      IF v_role <> 'dz23_app' THEN
        FOREACH v_privilege IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE'] LOOP
          IF pg_catalog.has_any_column_privilege(v_role, v_table, v_privilege) THEN
            RAISE EXCEPTION 'DZ23_F5_TRANSFERENCIAS_PRIVILEGE:%:%:%', v_table, v_role, v_privilege;
          END IF;
        END LOOP;
      END IF;
    END LOOP;
    IF NOT pg_catalog.has_table_privilege('dz23_app', v_table, 'SELECT') OR NOT pg_catalog.has_table_privilege('dz23_app', v_table, 'INSERT')
       OR pg_catalog.has_table_privilege('dz23_app', v_table, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F5_TRANSFERENCIAS_PRIVILEGE:dz23_app:%:acesso-minimo', v_table;
    END IF;
  END LOOP;
  IF pg_catalog.has_any_column_privilege('dz23_app', 'public.inventory_transfer_items', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F5_TRANSFERENCIAS_PRIVILEGE:dz23_app:inventory_transfer_items:UPDATE';
  END IF;
  FOREACH v_column IN ARRAY ARRAY['id', 'tenant_id', 'company_id', 'from_location_id', 'to_location_id', 'reason', 'idempotency_key', 'request_sha256',
    'created_at', 'created_by', 'updated_at'] LOOP
    IF pg_catalog.has_column_privilege('dz23_app', 'public.inventory_transfers', v_column, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F5_TRANSFERENCIAS_PRIVILEGE:dz23_app:inventory_transfers.%', v_column;
    END IF;
  END LOOP;
  -- O app continua só inserindo e lendo bloqueios (a F5-B1 já conferiu; a coluna nova não muda isso).
  IF pg_catalog.has_any_column_privilege('dz23_app', 'public.inventory_blocks', 'UPDATE') OR pg_catalog.has_table_privilege('dz23_app', 'public.inventory_blocks', 'DELETE') THEN
    RAISE EXCEPTION 'DZ23_F5_TRANSFERENCIAS_PRIVILEGE:dz23_app:inventory_blocks';
  END IF;

  FOREACH v_trigger IN ARRAY ARRAY['inventory_transfers:trg_inventory_transfers_guard', 'inventory_transfers:trg_inventory_transfers_no_delete',
    'inventory_transfers:trg_inventory_transfers_no_truncate', 'inventory_transfer_items:trg_inventory_transfer_items_append_only',
    'inventory_transfer_items:trg_inventory_transfer_items_no_truncate', 'inventory_blocks:trg_inventory_blocks_append_only'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t
                    WHERE t.tgrelid = ('public.' || pg_catalog.split_part(v_trigger, ':', 1))::pg_catalog.regclass
                      AND t.tgname = pg_catalog.split_part(v_trigger, ':', 2) AND NOT t.tgisinternal AND t.tgenabled <> 'D') THEN
      RAISE EXCEPTION 'DZ23_F5_TRANSFERENCIAS_TRIGGER_MISSING:%', v_trigger;
    END IF;
  END LOOP;

  -- Funções novas: dono dz23_migrator, search_path fixo, nenhuma SECURITY DEFINER, nada para PUBLIC.
  FOREACH v_function IN ARRAY ARRAY['dz23_private.f5_inventory_transfers_guard()', 'dz23_private.f5_inventory_transfers_no_delete()',
    'dz23_private.f5_inventory_transfer_items_reject()']::pg_catalog.regprocedure[] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function AND p.proowner = v_migrator AND NOT p.prosecdef
         AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
      RAISE EXCEPTION 'DZ23_F5_TRANSFERENCIAS_FUNCTION_UNSAFE:%', v_function;
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function
         AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee <> p.proowner))) THEN
      RAISE EXCEPTION 'DZ23_F5_TRANSFERENCIAS_FUNCTION_UNSAFE:acl:%', v_function;
    END IF;
  END LOOP;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_indexes WHERE schemaname = 'public' AND indexname = 'inventory_transfers_complete_key')
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_indexes WHERE schemaname = 'public' AND indexname = 'inventory_blocks_idempotency_key')
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'inventory_transfer_items_lot_fkey' AND contype = 'f') THEN
    RAISE EXCEPTION 'DZ23_F5_TRANSFERENCIAS_INDEX_MISSING';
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
    RAISE EXCEPTION 'DZ23_F5_TRANSFERENCIAS_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f5b4_check$;

SET LOCAL search_path TO DEFAULT;
