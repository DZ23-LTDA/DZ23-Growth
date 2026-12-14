-- F5-B1: razão de estoque v2 — depósitos, saldo por depósito e lote, lotes, reservas, bloqueios e valor (ADR-0007 §2.1,
-- §2.3, §2.6, §2.7, §2.8, §2.10; achados P-02, P-03, P-09, P-10). Migração para a frente (expand): nenhuma coluna ou
-- tabela antiga sai, nenhum dado é apagado. Roda na transação do motor, como dz23_migrator.
--
-- 1. dz23_private.round_half_even_cents(numeric) → bigint: centavos pela NBR 5891 (empate exato → par). O round(numeric)
--    do Postgres arredonda o empate para longe do zero e NÃO serve (P-09). dz23_private.allocate_cents_largest_remainder:
--    rateio pelo maior resto (empate → menor índice), igual a allocateProportionally (backend/shared/src/money.ts). As
--    duas são SECURITY INVOKER, search_path fixo, só o migrador executa (usadas só pela abertura).
-- 2. catalog_items: tracks_lots e tracks_expiry (só controla lote/validade quem marca; validade exige lote).
-- 3. inventory_item_stock: stock_value_cents (valor total do estoque da empresa, centavos, inteiro seguro), cost_unknown
--    e max_stock. A regra "saldo zero ⇒ valor zero" fica no gatilho do caminho novo até a L1 validar o CHECK.
-- 4. Tabelas novas (padrão F5, RLS ENABLE + FORCE por dz23.tenant_id/company_id, GRANT mínimo, sem DELETE para o app):
--    inventory_locations (depósito; um padrão de venda por (empresa, unidade) inclusive sem unidade; unidade imutável
--    depois do 1º movimento; desativar com saldo recusado), inventory_lots, inventory_location_balances (depósito × lote,
--    em mãos/reservado/bloqueado, reservado + bloqueado ≤ em mãos), inventory_reservations, inventory_blocks (só-inserção:
--    liberar é linha nova) e inventory_settings (uma linha por empresa).
-- 5. inventory_stock_movements (o razão único): location_id, lot_id, value_cents (com sinal), previous/resulting_value_cents
--    (valor da EMPRESA antes e depois), origem, reverses_movement_id (estorno TOTAL, único), returned_movement_id
--    (devolução PARCIAL, não único — P-03), fingerprint; os 17 tipos; "caminho novo" = location_id IS NOT NULL, com a
--    corrente previous/resulting conferida por CHECK, o sinal do tipo e a unidade do depósito; o legado (sem depósito)
--    continua aceito como hoje até a L1. effect_key única no caminho novo por índice FILTRADO (o índice por produto dos
--    legados fica: a venda do PDV repete a chave em vários produtos — P-02). Só-inserção: gatilho que recusa UPDATE,
--    DELETE e TRUNCATE de todos (inclusive o dono) e REVOKE UPDATE, DELETE do dz23_app (P-10).
--    cost_difference_cents NÃO é coluna do razão (ADR-0007 §2.5 (3)): vai para a C5 e para o evento.
-- 6. Gatilho adiado do saldo da empresa (enforce_inventory_item_stock_ledger, F2) estendido ao valor: no caminho novo o
--    movimento da transação tem de bater quantidade E valor (antes/depois), e saldo zero com valor ≠ 0 é recusado; no
--    legado, só a quantidade (valor não muda). Gatilho adiado novo no depósito × lote: mudar em mãos exige movimento da
--    transação com o mesmo depósito, produto e lote.
-- 7. Abertura do legado (ADR-0007 §2.6 (3)–(4)): "Depósito principal" (PRINCIPAL, sem unidade) por empresa (a de
--    companies ou a que tem saldo, mesmo sem linha em companies) e um depósito por unidade (UN-<código>), todos padrão de
--    venda; o saldo da EMPRESA é a autoridade. Por produto: Σ unidades ≤ empresa
--    → cada unidade no depósito dela e o resto no principal; Σ unidades > empresa (o PDV baixa só a empresa, P-05) → tudo
--    no principal, os saldos das unidades reabertos em zero por movimento (sem depósito, auditável) e o produto no
--    relatório com os dois números. Valor de abertura = round_half_even_cents(estoque × custo × 100) (custo da variação,
--    senão do item; custo nulo ou zero → valor 0 e cost_unknown), repartido entre os depósitos pelo maior resto sobre as
--    quantidades. Um movimento opening_balance por produto e depósito com saldo (effect_key opening:<produto>:<depósito>,
--    corrente previous/resulting a partir de zero). Relatório por empresa em legacy_migration_reports (nada é ajustado em
--    silêncio). A abertura NÃO emite AccountingEvent (ADR-0007 §2.13, P-07).
-- Bloco final (falha fechada): RLS + FORCE e políticas exatas, privilégios, gatilhos, funções (dono, search_path, ACL),
-- dono de TODA função SECURITY DEFINER e as somas da abertura (empresa = Σ depósitos = Σ razão novo; unidade = Σ
-- depósitos da unidade; valor = Σ valores do razão novo; padrão de venda por empresa e por unidade).
--
-- Índices em tabela que já tem dado (inventory_stock_movements): CREATE INDEX comum, na transação do motor (o motor aplica
-- cada migração numa transação; CONCURRENTLY não roda em transação). Justificativa para o runbook: o razão só existe no
-- ambiente local e no seed sintético (nenhum cliente em produção na F5); a trava ACCESS EXCLUSIVE da abertura já é
-- necessária para a abertura não correr com venda. Com volume real, a abertura vira janela de manutenção.
--
-- Reversão manual: scripts/down/20261213000200_f5_razao_de_estoque_v2.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f5b1_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_RAZAO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.inventory_item_stock') IS NULL
     OR pg_catalog.to_regclass('public.inventory_stock_movements') IS NULL
     OR pg_catalog.to_regclass('public.inventory_stock_balances') IS NULL
     OR pg_catalog.to_regclass('public.legacy_migration_reports') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.enforce_inventory_item_stock_ledger()') IS NULL
     OR NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_constraint AS constraint_row
        WHERE constraint_row.conrelid = pg_catalog.to_regclass('public.access_profile_grants')
          AND constraint_row.conname = 'access_profile_grants_resource_check'
          AND pg_catalog.strpos(pg_catalog.pg_get_constraintdef(constraint_row.oid), '''service_orders''') > 0) THEN
    RAISE EXCEPTION 'DZ23_F5_RAZAO_DEPENDENCY_MISSING:%', 'estoque da F2 e acesso da F5-A1'
      USING HINT = 'As migrações até a 20261213000100_f5_recursos_de_acesso.sql precisam estar aplicadas.';
  END IF;
END
$f5b1_role$;

-- ------------------------------------------------------------------------------------------------
-- 1. Funções da abertura: meio-par e rateio pelo maior resto.
-- ------------------------------------------------------------------------------------------------
CREATE FUNCTION dz23_private.round_half_even_cents(p_value numeric) RETURNS bigint
    LANGUAGE plpgsql IMMUTABLE STRICT SECURITY INVOKER
    SET search_path TO 'pg_catalog'
    AS $round$
DECLARE
  v_integer numeric := trunc(abs(p_value));
  v_fraction numeric := abs(p_value) - trunc(abs(p_value));
BEGIN
  -- NBR 5891: descartado > meio sobe; = meio exato sobe só se o último mantido for ímpar (fica par); simétrico no sinal.
  IF v_fraction > 0.5 OR (v_fraction = 0.5 AND mod(v_integer, 2) = 1) THEN
    v_integer := v_integer + 1;
  END IF;
  RETURN (CASE WHEN p_value < 0 THEN -v_integer ELSE v_integer END)::bigint;
END;
$round$;
ALTER FUNCTION dz23_private.round_half_even_cents(numeric) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.round_half_even_cents(numeric) FROM PUBLIC;

CREATE FUNCTION dz23_private.allocate_cents_largest_remainder(p_total bigint, p_weights bigint[]) RETURNS bigint[]
    LANGUAGE plpgsql IMMUTABLE STRICT SECURITY INVOKER
    SET search_path TO 'pg_catalog'
    AS $allocate$
DECLARE
  v_count integer := COALESCE(array_length(p_weights, 1), 0);
  v_sum numeric := 0;
  v_shares bigint[] := ARRAY[]::bigint[];
  v_left numeric;
  v_index integer;
  v_next record;
BEGIN
  -- Igual a allocateProportionally (money.ts): piso de cada fatia; os centavos que sobram vão, um a um, para os maiores
  -- restos (empate: menor índice). Soma sempre exata. Só total ≥ 0 e pesos ≥ 0 (a abertura não tem outro caso).
  IF v_count = 0 OR p_total < 0 THEN
    RAISE EXCEPTION 'DZ23_F5_ALLOCATION_INVALID' USING ERRCODE = '22023';
  END IF;
  FOR v_index IN 1..v_count LOOP
    IF p_weights[v_index] IS NULL OR p_weights[v_index] < 0 THEN
      RAISE EXCEPTION 'DZ23_F5_ALLOCATION_INVALID' USING ERRCODE = '22023';
    END IF;
    v_sum := v_sum + p_weights[v_index];
  END LOOP;
  IF p_total = 0 THEN
    RETURN array_fill(0::bigint, ARRAY[v_count]);
  END IF;
  IF v_sum = 0 THEN
    RAISE EXCEPTION 'DZ23_F5_ALLOCATION_NO_WEIGHT' USING ERRCODE = '22023';
  END IF;
  v_left := p_total;
  FOR v_index IN 1..v_count LOOP
    v_shares := v_shares || div(p_total::numeric * p_weights[v_index], v_sum)::bigint;
    v_left := v_left - v_shares[v_index];
  END LOOP;
  FOR v_next IN
    SELECT weight.position
      FROM unnest(p_weights) WITH ORDINALITY AS weight(value, position)
     ORDER BY mod(p_total::numeric * weight.value, v_sum) DESC, weight.position
  LOOP
    EXIT WHEN v_left = 0;
    v_shares[v_next.position] := v_shares[v_next.position] + 1;
    v_left := v_left - 1;
  END LOOP;
  RETURN v_shares;
END;
$allocate$;
ALTER FUNCTION dz23_private.allocate_cents_largest_remainder(bigint, bigint[]) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.allocate_cents_largest_remainder(bigint, bigint[]) FROM PUBLIC;

-- Só-inserção do estoque: recusa UPDATE, DELETE (por linha) e TRUNCATE (por comando) de todos, inclusive o dono.
CREATE FUNCTION dz23_private.inventory_reject_mutation() RETURNS trigger
    LANGUAGE plpgsql SECURITY INVOKER
    SET search_path TO 'pg_catalog'
    AS $reject$
BEGIN
  RAISE EXCEPTION 'DZ23_INVENTORY_APPEND_ONLY' USING ERRCODE = '42501', HINT = 'DZ23_INVENTORY_APPEND_ONLY',
    DETAIL = pg_catalog.format('%s em %s: o razão de estoque e os bloqueios só recebem inserção; corrija com estorno, devolução ou liberação.', TG_OP, TG_TABLE_NAME);
END;
$reject$;
ALTER FUNCTION dz23_private.inventory_reject_mutation() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.inventory_reject_mutation() FROM PUBLIC;

-- ------------------------------------------------------------------------------------------------
-- 2. Catálogo: controle de lote e de validade.
-- ------------------------------------------------------------------------------------------------
ALTER TABLE public.catalog_items
  ADD COLUMN tracks_lots boolean DEFAULT false NOT NULL,
  ADD COLUMN tracks_expiry boolean DEFAULT false NOT NULL;
ALTER TABLE public.catalog_items
  ADD CONSTRAINT catalog_items_tracks_expiry_check CHECK ((NOT tracks_expiry) OR tracks_lots);
COMMENT ON COLUMN public.catalog_items.tracks_lots IS 'F5-B1: o produto (e as variações) controla lote: entrada exige lote; saída sem lote sai por FEFO (ADR-0007 §2.7).';
COMMENT ON COLUMN public.catalog_items.tracks_expiry IS 'F5-B1: o lote do produto exige validade (só com tracks_lots).';

-- ------------------------------------------------------------------------------------------------
-- 3. Saldo da empresa: valor total do estoque, custo desconhecido e máximo.
-- ------------------------------------------------------------------------------------------------
ALTER TABLE public.inventory_item_stock
  ADD COLUMN stock_value_cents bigint DEFAULT 0 NOT NULL,
  ADD COLUMN cost_unknown boolean DEFAULT false NOT NULL,
  ADD COLUMN max_stock numeric(15,3);
ALTER TABLE public.inventory_item_stock
  ADD CONSTRAINT inventory_item_stock_value_check CHECK (((stock_value_cents >= 0) AND (stock_value_cents <= 9007199254740991))),
  ADD CONSTRAINT inventory_item_stock_max_stock_check CHECK (((max_stock IS NULL) OR ((max_stock >= (0)::numeric) AND ((min_stock IS NULL) OR (max_stock >= min_stock)))));
COMMENT ON COLUMN public.inventory_item_stock.stock_value_cents IS 'F5-B1: valor total do estoque da empresa em centavos (custo médio ponderado móvel guardado como valor, ADR-0007 §2.3). Só o razão grava.';
COMMENT ON COLUMN public.inventory_item_stock.cost_unknown IS 'F5-B1: há unidades sem custo na média (entrada com valor 0); sai na 1ª entrada com valor > 0 (ADR-0007 §2.6).';

-- ------------------------------------------------------------------------------------------------
-- 4a. Depósitos.
-- ------------------------------------------------------------------------------------------------
CREATE TABLE public.inventory_locations (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    business_unit_id uuid,
    code text NOT NULL,
    name text NOT NULL,
    is_default_for_sales boolean DEFAULT false NOT NULL,
    active boolean DEFAULT true NOT NULL,
    create_request_sha256 text,
    legacy_source text,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT inventory_locations_pkey PRIMARY KEY (id),
    CONSTRAINT inventory_locations_scope_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT inventory_locations_code_key UNIQUE (tenant_id, company_id, code),
    CONSTRAINT inventory_locations_scope_check CHECK (((pg_catalog.char_length(tenant_id) >= 1) AND (pg_catalog.char_length(tenant_id) <= 200) AND (pg_catalog.char_length(company_id) >= 1) AND (pg_catalog.char_length(company_id) <= 200))),
    CONSTRAINT inventory_locations_code_check CHECK ((code ~ '^[A-Z0-9][A-Z0-9_-]{0,39}$'::text)),
    CONSTRAINT inventory_locations_name_check CHECK (((pg_catalog.btrim(name) <> ''::text) AND (pg_catalog.char_length(name) <= 120))),
    CONSTRAINT inventory_locations_default_active_check CHECK ((NOT is_default_for_sales) OR active),
    CONSTRAINT inventory_locations_request_hash_check CHECK (((create_request_sha256 IS NULL) OR (create_request_sha256 ~ '^[0-9a-f]{64}$'::text))),
    CONSTRAINT inventory_locations_legacy_source_check CHECK (((legacy_source IS NULL) OR ((pg_catalog.char_length(legacy_source) >= 1) AND (pg_catalog.char_length(legacy_source) <= 40)))),
    CONSTRAINT inventory_locations_actor_check CHECK (((pg_catalog.char_length(created_by) >= 1) AND (pg_catalog.char_length(created_by) <= 200))),
    CONSTRAINT inventory_locations_business_unit_fkey FOREIGN KEY (tenant_id, company_id, business_unit_id) REFERENCES public.business_units(tenant_id, company_id, id) ON DELETE RESTRICT
);
COMMENT ON TABLE public.inventory_locations IS 'F5-B1: depósito de estoque de uma unidade de negócio (ou da empresa, sem unidade). Um padrão de venda por (empresa, unidade). ADR-0007 §2.7.';
CREATE UNIQUE INDEX inventory_locations_default_for_sales_key ON public.inventory_locations USING btree (tenant_id, company_id, business_unit_id) NULLS NOT DISTINCT WHERE is_default_for_sales;
CREATE INDEX idx_inventory_locations_business_unit ON public.inventory_locations USING btree (tenant_id, company_id, business_unit_id) WHERE (business_unit_id IS NOT NULL);

-- ------------------------------------------------------------------------------------------------
-- 4b. Lotes.
-- ------------------------------------------------------------------------------------------------
CREATE TABLE public.inventory_lots (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    product_id uuid NOT NULL,
    code text NOT NULL,
    manufactured_on date,
    expires_on date,
    supplier_party_id uuid,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT inventory_lots_pkey PRIMARY KEY (id),
    CONSTRAINT inventory_lots_scope_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT inventory_lots_scope_product_key UNIQUE (tenant_id, company_id, id, product_id),
    CONSTRAINT inventory_lots_code_key UNIQUE (tenant_id, company_id, product_id, code),
    CONSTRAINT inventory_lots_scope_check CHECK (((pg_catalog.char_length(tenant_id) >= 1) AND (pg_catalog.char_length(tenant_id) <= 200) AND (pg_catalog.char_length(company_id) >= 1) AND (pg_catalog.char_length(company_id) <= 200))),
    CONSTRAINT inventory_lots_code_check CHECK (((pg_catalog.btrim(code) <> ''::text) AND (pg_catalog.char_length(code) <= 60))),
    CONSTRAINT inventory_lots_dates_check CHECK (((manufactured_on IS NULL) OR (expires_on IS NULL) OR (manufactured_on <= expires_on))),
    CONSTRAINT inventory_lots_actor_check CHECK (((pg_catalog.char_length(created_by) >= 1) AND (pg_catalog.char_length(created_by) <= 200))),
    -- A linha de saldo da empresa pode nascer depois do lote na mesma transação (o razão cria o lote em T2 e a linha em
    -- T3, ADR-0007 §2.9): FK conferida no commit.
    CONSTRAINT inventory_lots_product_fkey FOREIGN KEY (tenant_id, company_id, product_id) REFERENCES public.inventory_item_stock(tenant_id, company_id, product_id) DEFERRABLE INITIALLY DEFERRED,
    CONSTRAINT inventory_lots_supplier_fkey FOREIGN KEY (tenant_id, company_id, supplier_party_id) REFERENCES public.parties(tenant_id, company_id, id) ON DELETE RESTRICT
);
COMMENT ON TABLE public.inventory_lots IS 'F5-B1: lote de produto com controle de lote (catalog_items.tracks_lots). Criado só pelo razão (lot-upsert da B2). ADR-0007 §2.7.';
CREATE INDEX idx_inventory_lots_expiry ON public.inventory_lots USING btree (tenant_id, company_id, product_id, expires_on, id);

-- ------------------------------------------------------------------------------------------------
-- 4c. Saldo por depósito × lote.
-- ------------------------------------------------------------------------------------------------
CREATE TABLE public.inventory_location_balances (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    location_id uuid NOT NULL,
    product_id uuid NOT NULL,
    lot_id uuid,
    on_hand numeric(15,3) DEFAULT 0 NOT NULL,
    reserved numeric(15,3) DEFAULT 0 NOT NULL,
    blocked numeric(15,3) DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT inventory_location_balances_pkey PRIMARY KEY (id),
    CONSTRAINT inventory_location_balances_key UNIQUE NULLS NOT DISTINCT (tenant_id, company_id, location_id, product_id, lot_id),
    CONSTRAINT inventory_location_balances_scope_check CHECK (((pg_catalog.char_length(tenant_id) >= 1) AND (pg_catalog.char_length(tenant_id) <= 200) AND (pg_catalog.char_length(company_id) >= 1) AND (pg_catalog.char_length(company_id) <= 200))),
    CONSTRAINT inventory_location_balances_on_hand_check CHECK ((on_hand >= (0)::numeric)),
    CONSTRAINT inventory_location_balances_reserved_check CHECK ((reserved >= (0)::numeric)),
    CONSTRAINT inventory_location_balances_blocked_check CHECK ((blocked >= (0)::numeric)),
    CONSTRAINT inventory_location_balances_available_check CHECK (((reserved + blocked) <= on_hand)),
    CONSTRAINT inventory_location_balances_actor_check CHECK (((pg_catalog.char_length(created_by) >= 1) AND (pg_catalog.char_length(created_by) <= 200))),
    CONSTRAINT inventory_location_balances_location_fkey FOREIGN KEY (tenant_id, company_id, location_id) REFERENCES public.inventory_locations(tenant_id, company_id, id) ON DELETE RESTRICT,
    CONSTRAINT inventory_location_balances_lot_fkey FOREIGN KEY (tenant_id, company_id, lot_id, product_id) REFERENCES public.inventory_lots(tenant_id, company_id, id, product_id) ON DELETE RESTRICT,
    CONSTRAINT inventory_location_balances_product_fkey FOREIGN KEY (tenant_id, company_id, product_id) REFERENCES public.inventory_item_stock(tenant_id, company_id, product_id) ON DELETE RESTRICT
);
COMMENT ON TABLE public.inventory_location_balances IS 'F5-B1: saldo por depósito × lote (lot_id nulo para quem não controla lote). Disponível = em mãos − reservado − bloqueado. Só o razão muda em mãos (gatilho adiado). ADR-0007 §2.7, §2.8.';
CREATE INDEX idx_inventory_location_balances_product ON public.inventory_location_balances USING btree (tenant_id, company_id, product_id, location_id);

-- ------------------------------------------------------------------------------------------------
-- 4d. Reservas.
-- ------------------------------------------------------------------------------------------------
CREATE TABLE public.inventory_reservations (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    location_id uuid NOT NULL,
    product_id uuid NOT NULL,
    lot_id uuid,
    quantity numeric(15,3) NOT NULL,
    owner_kind text NOT NULL,
    owner_id text NOT NULL,
    owner_line_id text NOT NULL,
    status text DEFAULT 'ativa'::text NOT NULL,
    expires_at timestamp with time zone,
    consumed_at timestamp with time zone,
    released_at timestamp with time zone,
    reason text,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT inventory_reservations_pkey PRIMARY KEY (id),
    CONSTRAINT inventory_reservations_scope_check CHECK (((pg_catalog.char_length(tenant_id) >= 1) AND (pg_catalog.char_length(tenant_id) <= 200) AND (pg_catalog.char_length(company_id) >= 1) AND (pg_catalog.char_length(company_id) <= 200))),
    CONSTRAINT inventory_reservations_quantity_check CHECK ((quantity > (0)::numeric)),
    CONSTRAINT inventory_reservations_owner_kind_check CHECK ((owner_kind = ANY (ARRAY['venda'::text, 'ordem_servico'::text, 'manual'::text]))),
    CONSTRAINT inventory_reservations_owner_check CHECK (((pg_catalog.char_length(owner_id) >= 1) AND (pg_catalog.char_length(owner_id) <= 200) AND (pg_catalog.char_length(owner_line_id) >= 1) AND (pg_catalog.char_length(owner_line_id) <= 200))),
    CONSTRAINT inventory_reservations_status_check CHECK ((status = ANY (ARRAY['ativa'::text, 'consumida'::text, 'liberada'::text, 'expirada'::text]))),
    CONSTRAINT inventory_reservations_consumed_check CHECK (((status = 'consumida'::text) = (consumed_at IS NOT NULL))),
    CONSTRAINT inventory_reservations_released_check CHECK (((status = ANY (ARRAY['liberada'::text, 'expirada'::text])) = (released_at IS NOT NULL))),
    CONSTRAINT inventory_reservations_reason_check CHECK (((reason IS NULL) OR (pg_catalog.char_length(reason) <= 500))),
    CONSTRAINT inventory_reservations_actor_check CHECK (((pg_catalog.char_length(created_by) >= 1) AND (pg_catalog.char_length(created_by) <= 200))),
    CONSTRAINT inventory_reservations_location_fkey FOREIGN KEY (tenant_id, company_id, location_id) REFERENCES public.inventory_locations(tenant_id, company_id, id) ON DELETE RESTRICT,
    CONSTRAINT inventory_reservations_lot_fkey FOREIGN KEY (tenant_id, company_id, lot_id, product_id) REFERENCES public.inventory_lots(tenant_id, company_id, id, product_id) ON DELETE RESTRICT,
    CONSTRAINT inventory_reservations_product_fkey FOREIGN KEY (tenant_id, company_id, product_id) REFERENCES public.inventory_item_stock(tenant_id, company_id, product_id) ON DELETE RESTRICT
);
COMMENT ON TABLE public.inventory_reservations IS 'F5-B1: reserva de quantidade por depósito × lote com dono (venda, OS, manual) e validade. Consumida pelo razão (consumeReservation, B2); criada/liberada pela B4. ADR-0007 §2.8.';
CREATE UNIQUE INDEX inventory_reservations_owner_active_key ON public.inventory_reservations USING btree (tenant_id, company_id, owner_kind, owner_id, owner_line_id) WHERE (status = 'ativa'::text);
CREATE INDEX idx_inventory_reservations_balance ON public.inventory_reservations USING btree (tenant_id, company_id, location_id, product_id, lot_id) WHERE (status = 'ativa'::text);
CREATE INDEX idx_inventory_reservations_expiry ON public.inventory_reservations USING btree (tenant_id, company_id, expires_at, id) WHERE ((status = 'ativa'::text) AND (expires_at IS NOT NULL));

-- ------------------------------------------------------------------------------------------------
-- 4e. Bloqueios (só-inserção: liberar é linha nova).
-- ------------------------------------------------------------------------------------------------
CREATE TABLE public.inventory_blocks (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    location_id uuid NOT NULL,
    product_id uuid NOT NULL,
    lot_id uuid,
    quantity numeric(15,3) NOT NULL,
    reason text NOT NULL,
    releases_block_id uuid,
    released_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT inventory_blocks_pkey PRIMARY KEY (id),
    CONSTRAINT inventory_blocks_scope_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT inventory_blocks_release_key UNIQUE (tenant_id, company_id, releases_block_id),
    CONSTRAINT inventory_blocks_scope_check CHECK (((pg_catalog.char_length(tenant_id) >= 1) AND (pg_catalog.char_length(tenant_id) <= 200) AND (pg_catalog.char_length(company_id) >= 1) AND (pg_catalog.char_length(company_id) <= 200))),
    CONSTRAINT inventory_blocks_quantity_check CHECK ((quantity > (0)::numeric)),
    CONSTRAINT inventory_blocks_reason_check CHECK (((pg_catalog.btrim(reason) <> ''::text) AND (pg_catalog.char_length(reason) <= 500))),
    CONSTRAINT inventory_blocks_release_pair_check CHECK (((releases_block_id IS NULL) = (released_at IS NULL))),
    CONSTRAINT inventory_blocks_release_self_check CHECK (((releases_block_id IS NULL) OR (releases_block_id <> id))),
    CONSTRAINT inventory_blocks_actor_check CHECK (((pg_catalog.char_length(created_by) >= 1) AND (pg_catalog.char_length(created_by) <= 200))),
    CONSTRAINT inventory_blocks_release_fkey FOREIGN KEY (tenant_id, company_id, releases_block_id) REFERENCES public.inventory_blocks(tenant_id, company_id, id) ON DELETE RESTRICT,
    CONSTRAINT inventory_blocks_location_fkey FOREIGN KEY (tenant_id, company_id, location_id) REFERENCES public.inventory_locations(tenant_id, company_id, id) ON DELETE RESTRICT,
    CONSTRAINT inventory_blocks_lot_fkey FOREIGN KEY (tenant_id, company_id, lot_id, product_id) REFERENCES public.inventory_lots(tenant_id, company_id, id, product_id) ON DELETE RESTRICT,
    CONSTRAINT inventory_blocks_product_fkey FOREIGN KEY (tenant_id, company_id, product_id) REFERENCES public.inventory_item_stock(tenant_id, company_id, product_id) ON DELETE RESTRICT
);
COMMENT ON TABLE public.inventory_blocks IS 'F5-B1: quantidade bloqueada por depósito × lote com motivo, quem e quando; liberar = linha nova com releases_block_id e released_at (só-inserção). Bloqueado nunca sai por venda. ADR-0007 §2.8.';
CREATE INDEX idx_inventory_blocks_balance ON public.inventory_blocks USING btree (tenant_id, company_id, location_id, product_id, lot_id);

-- ------------------------------------------------------------------------------------------------
-- 4f. Configuração do estoque (uma linha por empresa).
-- ------------------------------------------------------------------------------------------------
CREATE TABLE public.inventory_settings (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    reserve_on_sales_order boolean DEFAULT false NOT NULL,
    expiry_alert_days integer DEFAULT 30 NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT inventory_settings_pkey PRIMARY KEY (id),
    CONSTRAINT inventory_settings_company_key UNIQUE (tenant_id, company_id),
    CONSTRAINT inventory_settings_scope_check CHECK (((pg_catalog.char_length(tenant_id) >= 1) AND (pg_catalog.char_length(tenant_id) <= 200) AND (pg_catalog.char_length(company_id) >= 1) AND (pg_catalog.char_length(company_id) <= 200))),
    CONSTRAINT inventory_settings_expiry_alert_days_check CHECK (((expiry_alert_days >= 1) AND (expiry_alert_days <= 365))),
    CONSTRAINT inventory_settings_actor_check CHECK (((pg_catalog.char_length(created_by) >= 1) AND (pg_catalog.char_length(created_by) <= 200)))
);
COMMENT ON TABLE public.inventory_settings IS 'F5-B1: configuração do estoque da empresa: reservar na venda de Vendas (B8) e antecedência do alerta de validade (B3). Escrita com inventory.edit.';

-- ------------------------------------------------------------------------------------------------
-- 4g. Guardas das tabelas novas (SECURITY INVOKER: leem com o RLS de quem grava).
-- ------------------------------------------------------------------------------------------------
CREATE FUNCTION dz23_private.inventory_location_guard() RETURNS trigger
    LANGUAGE plpgsql SECURITY INVOKER
    SET search_path TO 'pg_catalog'
    AS $location_guard$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.code IS DISTINCT FROM OLD.code OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.create_request_sha256 IS DISTINCT FROM OLD.create_request_sha256 OR NEW.legacy_source IS DISTINCT FROM OLD.legacy_source THEN
    RAISE EXCEPTION 'INVENTORY_LOCATION_KEY_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_INVENTORY_LOCATION_KEY_IMMUTABLE',
      DETAIL = 'Id, empresa, código e origem de um depósito não mudam.';
  END IF;
  IF NEW.business_unit_id IS DISTINCT FROM OLD.business_unit_id AND EXISTS (
       SELECT 1 FROM public.inventory_stock_movements AS movement
        WHERE movement.tenant_id = OLD.tenant_id AND movement.company_id = OLD.company_id AND movement.location_id = OLD.id) THEN
    RAISE EXCEPTION 'INVENTORY_LOCATION_UNIT_LOCKED' USING ERRCODE = '23514', HINT = 'DZ23_INVENTORY_LOCATION_UNIT_LOCKED',
      DETAIL = 'A unidade de um depósito com movimentos não muda (ADR-0007 §2.7).';
  END IF;
  IF OLD.active AND NOT NEW.active AND EXISTS (
       SELECT 1 FROM public.inventory_location_balances AS balance
        WHERE balance.tenant_id = OLD.tenant_id AND balance.company_id = OLD.company_id AND balance.location_id = OLD.id
          AND (balance.on_hand > 0 OR balance.reserved > 0 OR balance.blocked > 0)) THEN
    RAISE EXCEPTION 'INVENTORY_LOCATION_HAS_STOCK' USING ERRCODE = '23514', HINT = 'DZ23_INVENTORY_LOCATION_HAS_STOCK',
      DETAIL = 'Depósito com saldo (em mãos, reservado ou bloqueado) não se desativa (ADR-0007 §2.7).';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$location_guard$;
ALTER FUNCTION dz23_private.inventory_location_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.inventory_location_guard() FROM PUBLIC;
CREATE TRIGGER trg_inventory_locations_guard BEFORE UPDATE ON public.inventory_locations FOR EACH ROW EXECUTE FUNCTION dz23_private.inventory_location_guard();

CREATE FUNCTION dz23_private.inventory_lot_guard() RETURNS trigger
    LANGUAGE plpgsql SECURITY INVOKER
    SET search_path TO 'pg_catalog'
    AS $lot_guard$
DECLARE
  v_tracks_lots boolean;
  v_tracks_expiry boolean;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
       OR NEW.product_id IS DISTINCT FROM OLD.product_id OR NEW.code IS DISTINCT FROM OLD.code
       OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
      RAISE EXCEPTION 'INVENTORY_LOT_KEY_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_INVENTORY_LOT_KEY_IMMUTABLE',
        DETAIL = 'Id, empresa, produto e código de um lote não mudam.';
    END IF;
    NEW.updated_at := pg_catalog.now();
  END IF;
  -- Produto (item, ou o item da variação) precisa controlar lote; com validade, o lote precisa da data.
  SELECT item.tracks_lots, item.tracks_expiry INTO v_tracks_lots, v_tracks_expiry
    FROM public.catalog_items AS item
   WHERE item.tenant_id = NEW.tenant_id AND item.company_id = NEW.company_id
     AND (item.id = NEW.product_id OR item.id = (
       SELECT variant.item_id FROM public.catalog_item_variants AS variant
        WHERE variant.tenant_id = NEW.tenant_id AND variant.company_id = NEW.company_id AND variant.id = NEW.product_id))
   LIMIT 1;
  IF NOT COALESCE(v_tracks_lots, false) THEN
    RAISE EXCEPTION 'INVENTORY_LOT_NOT_TRACKED' USING ERRCODE = '23514', HINT = 'DZ23_INVENTORY_LOT_NOT_TRACKED',
      DETAIL = 'Só produto com controle de lote (catalog_items.tracks_lots) tem lote.';
  END IF;
  IF v_tracks_expiry AND NEW.expires_on IS NULL THEN
    RAISE EXCEPTION 'INVENTORY_LOT_EXPIRY_REQUIRED' USING ERRCODE = '23514', HINT = 'DZ23_INVENTORY_LOT_EXPIRY_REQUIRED',
      DETAIL = 'O produto controla validade: informe a validade do lote.';
  END IF;
  RETURN NEW;
END;
$lot_guard$;
ALTER FUNCTION dz23_private.inventory_lot_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.inventory_lot_guard() FROM PUBLIC;
CREATE TRIGGER trg_inventory_lots_guard BEFORE INSERT OR UPDATE ON public.inventory_lots FOR EACH ROW EXECUTE FUNCTION dz23_private.inventory_lot_guard();

CREATE FUNCTION dz23_private.inventory_balance_guard() RETURNS trigger
    LANGUAGE plpgsql SECURITY INVOKER
    SET search_path TO 'pg_catalog'
    AS $balance_guard$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.location_id IS DISTINCT FROM OLD.location_id OR NEW.product_id IS DISTINCT FROM OLD.product_id OR NEW.lot_id IS DISTINCT FROM OLD.lot_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'INVENTORY_BALANCE_KEY_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_INVENTORY_BALANCE_KEY_IMMUTABLE',
      DETAIL = 'Empresa, depósito, produto e lote de uma linha de saldo não mudam.';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$balance_guard$;
ALTER FUNCTION dz23_private.inventory_balance_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.inventory_balance_guard() FROM PUBLIC;
CREATE TRIGGER trg_inventory_location_balances_guard BEFORE UPDATE ON public.inventory_location_balances FOR EACH ROW EXECUTE FUNCTION dz23_private.inventory_balance_guard();

CREATE FUNCTION dz23_private.inventory_reservation_guard() RETURNS trigger
    LANGUAGE plpgsql SECURITY INVOKER
    SET search_path TO 'pg_catalog'
    AS $reservation_guard$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.location_id IS DISTINCT FROM OLD.location_id OR NEW.product_id IS DISTINCT FROM OLD.product_id OR NEW.lot_id IS DISTINCT FROM OLD.lot_id
     OR NEW.quantity IS DISTINCT FROM OLD.quantity OR NEW.owner_kind IS DISTINCT FROM OLD.owner_kind OR NEW.owner_id IS DISTINCT FROM OLD.owner_id
     OR NEW.owner_line_id IS DISTINCT FROM OLD.owner_line_id OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'INVENTORY_RESERVATION_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_INVENTORY_RESERVATION_IMMUTABLE',
      DETAIL = 'Só a situação de uma reserva muda (ativa → consumida, liberada ou expirada).';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND OLD.status <> 'ativa' THEN
    RAISE EXCEPTION 'INVENTORY_RESERVATION_CLOSED' USING ERRCODE = '23514', HINT = 'DZ23_INVENTORY_RESERVATION_CLOSED',
      DETAIL = 'Reserva consumida, liberada ou expirada não volta.';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$reservation_guard$;
ALTER FUNCTION dz23_private.inventory_reservation_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.inventory_reservation_guard() FROM PUBLIC;
CREATE TRIGGER trg_inventory_reservations_guard BEFORE UPDATE ON public.inventory_reservations FOR EACH ROW EXECUTE FUNCTION dz23_private.inventory_reservation_guard();

CREATE FUNCTION dz23_private.inventory_block_release_guard() RETURNS trigger
    LANGUAGE plpgsql SECURITY INVOKER
    SET search_path TO 'pg_catalog'
    AS $block_guard$
DECLARE
  v_block record;
BEGIN
  IF NEW.releases_block_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT block.location_id, block.product_id, block.lot_id, block.quantity, block.releases_block_id INTO v_block
    FROM public.inventory_blocks AS block
   WHERE block.tenant_id = NEW.tenant_id AND block.company_id = NEW.company_id AND block.id = NEW.releases_block_id;
  IF NOT FOUND OR v_block.releases_block_id IS NOT NULL
     OR v_block.location_id IS DISTINCT FROM NEW.location_id OR v_block.product_id IS DISTINCT FROM NEW.product_id
     OR v_block.lot_id IS DISTINCT FROM NEW.lot_id OR v_block.quantity IS DISTINCT FROM NEW.quantity THEN
    RAISE EXCEPTION 'INVENTORY_BLOCK_RELEASE_MISMATCH' USING ERRCODE = '23514', HINT = 'DZ23_INVENTORY_BLOCK_RELEASE_MISMATCH',
      DETAIL = 'A liberação aponta um bloqueio (não outra liberação) com o mesmo depósito, produto, lote e quantidade.';
  END IF;
  RETURN NEW;
END;
$block_guard$;
ALTER FUNCTION dz23_private.inventory_block_release_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.inventory_block_release_guard() FROM PUBLIC;
CREATE TRIGGER trg_inventory_blocks_release_guard BEFORE INSERT ON public.inventory_blocks FOR EACH ROW EXECUTE FUNCTION dz23_private.inventory_block_release_guard();
CREATE TRIGGER trg_inventory_blocks_append_only BEFORE UPDATE OR DELETE ON public.inventory_blocks FOR EACH ROW EXECUTE FUNCTION dz23_private.inventory_reject_mutation();
CREATE TRIGGER trg_inventory_blocks_no_truncate BEFORE TRUNCATE ON public.inventory_blocks FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.inventory_reject_mutation();

CREATE FUNCTION dz23_private.inventory_settings_guard() RETURNS trigger
    LANGUAGE plpgsql SECURITY INVOKER
    SET search_path TO 'pg_catalog'
    AS $settings_guard$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'INVENTORY_SETTINGS_KEY_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_INVENTORY_SETTINGS_KEY_IMMUTABLE',
      DETAIL = 'A configuração do estoque é da empresa; a empresa não muda.';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$settings_guard$;
ALTER FUNCTION dz23_private.inventory_settings_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.inventory_settings_guard() FROM PUBLIC;
CREATE TRIGGER trg_inventory_settings_guard BEFORE UPDATE ON public.inventory_settings FOR EACH ROW EXECUTE FUNCTION dz23_private.inventory_settings_guard();

-- Saldo do depósito × lote: mudar em mãos exige movimento da MESMA transação com o mesmo depósito, produto e lote.
CREATE FUNCTION dz23_private.enforce_inventory_location_balance_ledger() RETURNS trigger
    LANGUAGE plpgsql SECURITY INVOKER
    SET search_path TO 'pg_catalog'
    AS $balance_ledger$
DECLARE
  v_previous numeric(15,3);
BEGIN
  v_previous := CASE WHEN TG_OP = 'INSERT' THEN 0 ELSE OLD.on_hand END;
  IF v_previous = NEW.on_hand THEN
    RETURN NEW;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.inventory_stock_movements AS movement
     WHERE movement.tenant_id = NEW.tenant_id AND movement.company_id = NEW.company_id
       AND movement.location_id = NEW.location_id AND movement.product_id = NEW.product_id
       AND movement.lot_id IS NOT DISTINCT FROM NEW.lot_id
       AND movement.xmin = pg_catalog.pg_current_xact_id()::text::xid
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'INVENTORY_LOCATION_BALANCE_LEDGER_REQUIRED', HINT = 'DZ23_INVENTORY_LOCATION_BALANCE_LEDGER_REQUIRED',
      DETAIL = 'O saldo do depósito × lote só muda pelo razão (movimento da mesma transação).';
  END IF;
  RETURN NEW;
END;
$balance_ledger$;
ALTER FUNCTION dz23_private.enforce_inventory_location_balance_ledger() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.enforce_inventory_location_balance_ledger() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER trg_inventory_location_balances_ledger AFTER INSERT OR UPDATE OF on_hand ON public.inventory_location_balances
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION dz23_private.enforce_inventory_location_balance_ledger();

-- ------------------------------------------------------------------------------------------------
-- 4h. RLS e privilégios das tabelas novas (app só na empresa da transação; migrador vê tudo).
-- ------------------------------------------------------------------------------------------------
ALTER TABLE public.inventory_locations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_locations FORCE ROW LEVEL SECURITY;
CREATE POLICY inventory_locations_app_select ON public.inventory_locations FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inventory_locations_app_insert ON public.inventory_locations FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inventory_locations_app_update ON public.inventory_locations FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inventory_locations_migrator ON public.inventory_locations TO dz23_migrator USING (true) WITH CHECK (true);

ALTER TABLE public.inventory_lots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_lots FORCE ROW LEVEL SECURITY;
CREATE POLICY inventory_lots_app_select ON public.inventory_lots FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inventory_lots_app_insert ON public.inventory_lots FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inventory_lots_app_update ON public.inventory_lots FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inventory_lots_migrator ON public.inventory_lots TO dz23_migrator USING (true) WITH CHECK (true);

ALTER TABLE public.inventory_location_balances ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_location_balances FORCE ROW LEVEL SECURITY;
CREATE POLICY inventory_location_balances_app_select ON public.inventory_location_balances FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inventory_location_balances_app_insert ON public.inventory_location_balances FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inventory_location_balances_app_update ON public.inventory_location_balances FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inventory_location_balances_migrator ON public.inventory_location_balances TO dz23_migrator USING (true) WITH CHECK (true);

ALTER TABLE public.inventory_reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_reservations FORCE ROW LEVEL SECURITY;
CREATE POLICY inventory_reservations_app_select ON public.inventory_reservations FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inventory_reservations_app_insert ON public.inventory_reservations FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inventory_reservations_app_update ON public.inventory_reservations FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inventory_reservations_migrator ON public.inventory_reservations TO dz23_migrator USING (true) WITH CHECK (true);

ALTER TABLE public.inventory_blocks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_blocks FORCE ROW LEVEL SECURITY;
CREATE POLICY inventory_blocks_app_select ON public.inventory_blocks FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inventory_blocks_app_insert ON public.inventory_blocks FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inventory_blocks_migrator ON public.inventory_blocks TO dz23_migrator USING (true) WITH CHECK (true);

ALTER TABLE public.inventory_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY inventory_settings_app_select ON public.inventory_settings FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inventory_settings_app_insert ON public.inventory_settings FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inventory_settings_app_update ON public.inventory_settings FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inventory_settings_migrator ON public.inventory_settings TO dz23_migrator USING (true) WITH CHECK (true);

-- Privilégio mínimo: desfaz o ALTER DEFAULT PRIVILEGES do ambiente (que daria DELETE ao app) antes do GRANT. Sem
-- DELETE (saldo, lote, reserva e depósito não se apagam: desativa, consome, libera), sem TRUNCATE/REFERENCES/TRIGGER.
REVOKE ALL ON TABLE public.inventory_locations FROM PUBLIC;
REVOKE ALL ON TABLE public.inventory_locations FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT, UPDATE ON TABLE public.inventory_locations TO dz23_app;
REVOKE ALL ON TABLE public.inventory_lots FROM PUBLIC;
REVOKE ALL ON TABLE public.inventory_lots FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT, UPDATE ON TABLE public.inventory_lots TO dz23_app;
REVOKE ALL ON TABLE public.inventory_location_balances FROM PUBLIC;
REVOKE ALL ON TABLE public.inventory_location_balances FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT, UPDATE ON TABLE public.inventory_location_balances TO dz23_app;
REVOKE ALL ON TABLE public.inventory_reservations FROM PUBLIC;
REVOKE ALL ON TABLE public.inventory_reservations FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT, UPDATE ON TABLE public.inventory_reservations TO dz23_app;
REVOKE ALL ON TABLE public.inventory_blocks FROM PUBLIC;
REVOKE ALL ON TABLE public.inventory_blocks FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.inventory_blocks TO dz23_app;
REVOKE ALL ON TABLE public.inventory_settings FROM PUBLIC;
REVOKE ALL ON TABLE public.inventory_settings FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT, UPDATE ON TABLE public.inventory_settings TO dz23_app;

-- ------------------------------------------------------------------------------------------------
-- 5. O razão: colunas, tipos, vínculos de estorno/devolução, caminho novo × legado, índices e só-inserção.
-- ------------------------------------------------------------------------------------------------
ALTER TABLE public.inventory_stock_movements
  ADD COLUMN location_id uuid,
  ADD COLUMN lot_id uuid,
  ADD COLUMN value_cents bigint DEFAULT 0 NOT NULL,
  ADD COLUMN previous_value_cents bigint,
  ADD COLUMN resulting_value_cents bigint,
  ADD COLUMN origin_kind text,
  ADD COLUMN origin_id text,
  ADD COLUMN origin_line_id text,
  ADD COLUMN reverses_movement_id uuid,
  ADD COLUMN returned_movement_id uuid,
  ADD COLUMN fingerprint text;

ALTER TABLE public.inventory_stock_movements DROP CONSTRAINT inventory_stock_movements_movement_type_check;
ALTER TABLE public.inventory_stock_movements
  ADD CONSTRAINT inventory_stock_movements_movement_type_check CHECK ((movement_type = ANY (ARRAY['entry'::text, 'output'::text, 'adjustment'::text, 'pos_sale'::text, 'pos_reversal'::text, 'purchase_receipt'::text, 'purchase_return'::text, 'sale_output'::text, 'sale_reversal'::text, 'transfer_out'::text, 'transfer_in'::text, 'count_adjustment'::text, 'production_consume'::text, 'production_output'::text, 'service_order_consume'::text, 'service_order_reversal'::text, 'opening_balance'::text])));

ALTER TABLE public.inventory_stock_movements
  ADD CONSTRAINT inventory_stock_movements_scope_product_key UNIQUE (tenant_id, company_id, id, product_id),
  ADD CONSTRAINT inventory_stock_movements_reverses_key UNIQUE (tenant_id, company_id, reverses_movement_id),
  ADD CONSTRAINT inventory_stock_movements_value_check CHECK (((value_cents >= '-9007199254740991'::bigint) AND (value_cents <= 9007199254740991))),
  ADD CONSTRAINT inventory_stock_movements_company_value_check CHECK ((((previous_value_cents IS NULL) OR ((previous_value_cents >= 0) AND (previous_value_cents <= 9007199254740991))) AND ((resulting_value_cents IS NULL) OR ((resulting_value_cents >= 0) AND (resulting_value_cents <= 9007199254740991))))),
  ADD CONSTRAINT inventory_stock_movements_origin_check CHECK ((((origin_kind IS NULL) = (origin_id IS NULL)) AND ((origin_line_id IS NULL) OR (origin_id IS NOT NULL)) AND ((origin_kind IS NULL) OR (origin_kind ~ '^[a-z][a-z0-9_]{0,59}$'::text)) AND ((origin_id IS NULL) OR ((pg_catalog.char_length(origin_id) >= 1) AND (pg_catalog.char_length(origin_id) <= 200))) AND ((origin_line_id IS NULL) OR ((pg_catalog.char_length(origin_line_id) >= 1) AND (pg_catalog.char_length(origin_line_id) <= 200))))),
  ADD CONSTRAINT inventory_stock_movements_fingerprint_check CHECK (((fingerprint IS NULL) OR (fingerprint ~ '^[0-9a-f]{64}$'::text))),
  ADD CONSTRAINT inventory_stock_movements_reversal_kind_check CHECK (((reverses_movement_id IS NULL) OR (returned_movement_id IS NULL))),
  ADD CONSTRAINT inventory_stock_movements_reversal_self_check CHECK ((((reverses_movement_id IS NULL) OR (reverses_movement_id <> id)) AND ((returned_movement_id IS NULL) OR (returned_movement_id <> id)))),
  -- Legado (sem depósito): como hoje — os 5 tipos antigos, sem lote, sem valor e sem vínculo de estorno/devolução.
  ADD CONSTRAINT inventory_stock_movements_legacy_shape_check CHECK (((location_id IS NOT NULL) OR ((lot_id IS NULL) AND (value_cents = 0) AND (previous_value_cents IS NULL) AND (resulting_value_cents IS NULL) AND (reverses_movement_id IS NULL) AND (returned_movement_id IS NULL) AND (movement_type = ANY (ARRAY['entry'::text, 'output'::text, 'adjustment'::text, 'pos_sale'::text, 'pos_reversal'::text]))))),
  -- Caminho novo: valor da empresa antes/depois, effect_key, fingerprint e origem obrigatórios; quantidade ≠ 0.
  ADD CONSTRAINT inventory_stock_movements_new_path_required_check CHECK (((location_id IS NULL) OR ((previous_value_cents IS NOT NULL) AND (resulting_value_cents IS NOT NULL) AND (effect_key IS NOT NULL) AND (fingerprint IS NOT NULL) AND (origin_kind IS NOT NULL) AND (quantity <> (0)::numeric)))),
  -- Caminho novo: a corrente previous/resulting da empresa (quantidade e valor) e da unidade fecha a cada movimento.
  ADD CONSTRAINT inventory_stock_movements_new_path_chain_check CHECK (((location_id IS NULL) OR ((resulting_stock = (previous_stock + quantity)) AND (resulting_value_cents = (previous_value_cents + value_cents)) AND ((business_unit_id IS NULL) OR (resulting_unit_stock = (previous_unit_stock + quantity)))))),
  -- Caminho novo: o sinal da quantidade vem do tipo (ADR-0007 §2.1).
  ADD CONSTRAINT inventory_stock_movements_new_path_direction_check CHECK (((location_id IS NULL) OR ((movement_type = ANY (ARRAY['purchase_receipt'::text, 'production_output'::text, 'opening_balance'::text, 'entry'::text, 'transfer_in'::text, 'sale_reversal'::text, 'pos_reversal'::text, 'service_order_reversal'::text])) AND (quantity > (0)::numeric)) OR ((movement_type = ANY (ARRAY['sale_output'::text, 'pos_sale'::text, 'service_order_consume'::text, 'production_consume'::text, 'transfer_out'::text, 'output'::text, 'purchase_return'::text])) AND (quantity < (0)::numeric)) OR (movement_type = ANY (ARRAY['adjustment'::text, 'count_adjustment'::text])))),
  -- Caminho novo: o valor anda no mesmo sentido da quantidade (ou é zero).
  ADD CONSTRAINT inventory_stock_movements_new_path_value_sign_check CHECK (((location_id IS NULL) OR (value_cents = 0) OR ((value_cents > 0) = (quantity > (0)::numeric)))),
  ADD CONSTRAINT inventory_stock_movements_location_fkey FOREIGN KEY (tenant_id, company_id, location_id) REFERENCES public.inventory_locations(tenant_id, company_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT inventory_stock_movements_lot_fkey FOREIGN KEY (tenant_id, company_id, lot_id, product_id) REFERENCES public.inventory_lots(tenant_id, company_id, id, product_id) ON DELETE RESTRICT;
ALTER TABLE public.inventory_stock_movements
  ADD CONSTRAINT inventory_stock_movements_reverses_fkey FOREIGN KEY (tenant_id, company_id, reverses_movement_id, product_id) REFERENCES public.inventory_stock_movements(tenant_id, company_id, id, product_id) ON DELETE RESTRICT,
  ADD CONSTRAINT inventory_stock_movements_returned_fkey FOREIGN KEY (tenant_id, company_id, returned_movement_id, product_id) REFERENCES public.inventory_stock_movements(tenant_id, company_id, id, product_id) ON DELETE RESTRICT;

-- effect_key única por empresa NO CAMINHO NOVO (P-02). O índice por produto (uq_inventory_stock_movement_effect_product)
-- continua para os movimentos legados, que repetem a mesma chave em vários produtos.
CREATE UNIQUE INDEX uq_inventory_stock_movements_effect_key_v2 ON public.inventory_stock_movements USING btree (tenant_id, company_id, effect_key) WHERE ((effect_key IS NOT NULL) AND (location_id IS NOT NULL));
CREATE INDEX idx_inventory_stock_movements_returned ON public.inventory_stock_movements USING btree (tenant_id, company_id, returned_movement_id) WHERE (returned_movement_id IS NOT NULL);
CREATE INDEX idx_inventory_stock_movements_location ON public.inventory_stock_movements USING btree (tenant_id, company_id, location_id, product_id, lot_id) WHERE (location_id IS NOT NULL);
CREATE INDEX idx_inventory_stock_movements_origin ON public.inventory_stock_movements USING btree (tenant_id, company_id, origin_kind, origin_id) WHERE (origin_kind IS NOT NULL);

COMMENT ON COLUMN public.inventory_stock_movements.location_id IS 'F5-B1: depósito do movimento. Preenchido = caminho novo (razão v2, valor e corrente conferidos); nulo = legado até a L1 (ADR-0007 §2.1).';
COMMENT ON COLUMN public.inventory_stock_movements.value_cents IS 'F5-B1: valor do movimento em centavos, com sinal (custo médio na saída, valor exato da saída no estorno). Só o razão calcula (ADR-0007 §2.3, §2.5).';
COMMENT ON COLUMN public.inventory_stock_movements.reverses_movement_id IS 'F5-B1: estorno TOTAL do movimento apontado (uma vez só: índice único).';
COMMENT ON COLUMN public.inventory_stock_movements.returned_movement_id IS 'F5-B1: devolução PARCIAL do movimento apontado (repetível; ADR-0007 §2.5, P-03).';

-- Caminho novo: a unidade do movimento é a do depósito (o saldo da unidade = Σ depósitos da unidade, ADR-0007 §2.7).
CREATE FUNCTION dz23_private.inventory_movement_location_guard() RETURNS trigger
    LANGUAGE plpgsql SECURITY INVOKER
    SET search_path TO 'pg_catalog'
    AS $movement_guard$
DECLARE
  v_unit uuid;
BEGIN
  IF NEW.location_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT location.business_unit_id INTO v_unit
    FROM public.inventory_locations AS location
   WHERE location.tenant_id = NEW.tenant_id AND location.company_id = NEW.company_id AND location.id = NEW.location_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = '23503', MESSAGE = 'INVENTORY_LOCATION_NOT_FOUND', HINT = 'DZ23_INVENTORY_LOCATION_NOT_FOUND',
      DETAIL = 'O depósito do movimento não existe nesta empresa.';
  END IF;
  IF NEW.business_unit_id IS DISTINCT FROM v_unit THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'INVENTORY_MOVEMENT_UNIT_MISMATCH', HINT = 'DZ23_INVENTORY_MOVEMENT_UNIT_MISMATCH',
      DETAIL = 'A unidade do movimento precisa ser a unidade do depósito (nula para depósito da empresa).';
  END IF;
  RETURN NEW;
END;
$movement_guard$;
ALTER FUNCTION dz23_private.inventory_movement_location_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.inventory_movement_location_guard() FROM PUBLIC;
CREATE TRIGGER trg_inventory_stock_movements_location_guard BEFORE INSERT ON public.inventory_stock_movements FOR EACH ROW EXECUTE FUNCTION dz23_private.inventory_movement_location_guard();
CREATE TRIGGER trg_inventory_stock_movements_append_only BEFORE UPDATE OR DELETE ON public.inventory_stock_movements FOR EACH ROW EXECUTE FUNCTION dz23_private.inventory_reject_mutation();
CREATE TRIGGER trg_inventory_stock_movements_no_truncate BEFORE TRUNCATE ON public.inventory_stock_movements FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.inventory_reject_mutation();

-- P-10: o app só lê e insere no razão (hoje tinha UPDATE e DELETE, baseline :6645).
REVOKE ALL ON TABLE public.inventory_stock_movements FROM PUBLIC;
REVOKE ALL ON TABLE public.inventory_stock_movements FROM dz23_app;
GRANT SELECT, INSERT ON TABLE public.inventory_stock_movements TO dz23_app;

-- ------------------------------------------------------------------------------------------------
-- 6. Gatilho adiado do saldo da empresa, estendido ao valor (o gatilho em si é recriado depois da abertura).
-- ------------------------------------------------------------------------------------------------
DROP TRIGGER trg_inventory_item_stock_ledger ON public.inventory_item_stock;

CREATE OR REPLACE FUNCTION dz23_private.enforce_inventory_item_stock_ledger() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  v_previous numeric(15,3);
  v_previous_value bigint;
BEGIN
  v_previous := CASE WHEN TG_OP = 'INSERT' THEN 0 ELSE OLD.stock END;
  v_previous_value := CASE WHEN TG_OP = 'INSERT' THEN 0 ELSE OLD.stock_value_cents END;
  IF v_previous = NEW.stock AND v_previous_value = NEW.stock_value_cents THEN
    RETURN NEW;
  END IF;
  -- Caminho novo (F5-B1): o movimento da transação bate quantidade E valor da empresa, antes e depois.
  IF EXISTS (
    SELECT 1 FROM public.inventory_stock_movements m
     WHERE m.tenant_id = NEW.tenant_id AND m.company_id = NEW.company_id AND m.product_id = NEW.product_id
       AND m.location_id IS NOT NULL
       AND m.previous_stock = v_previous AND m.resulting_stock = NEW.stock
       AND m.previous_value_cents = v_previous_value AND m.resulting_value_cents = NEW.stock_value_cents
       AND m.xmin = pg_catalog.pg_current_xact_id()::text::xid
  ) THEN
    IF NEW.stock = 0 AND NEW.stock_value_cents <> 0 THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'INVENTORY_ZERO_STOCK_WITH_VALUE',
        DETAIL = 'Saldo zero com valor de estoque: a saída que zera o saldo leva todo o valor (ADR-0007 §2.3).';
    END IF;
    RETURN NEW;
  END IF;
  -- Legado (F2, até a L1): só a quantidade; o valor não muda pelo caminho antigo.
  IF v_previous_value = NEW.stock_value_cents AND EXISTS (
    SELECT 1 FROM public.inventory_stock_movements m
     WHERE m.tenant_id = NEW.tenant_id AND m.company_id = NEW.company_id AND m.product_id = NEW.product_id
       AND m.location_id IS NULL
       AND m.previous_stock = v_previous AND m.resulting_stock = NEW.stock
       AND m.xmin = pg_catalog.pg_current_xact_id()::text::xid
  ) THEN
    RETURN NEW;
  END IF;
  IF v_previous_value <> NEW.stock_value_cents THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'INVENTORY_STOCK_VALUE_LEDGER_REQUIRED',
      DETAIL = 'O valor do estoque da empresa só muda pelo razão (movimento do caminho novo da mesma transação, com o valor antes e depois).';
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'PRODUCT_STOCK_LEDGER_REQUIRED';
END;
$$;
REVOKE ALL ON FUNCTION dz23_private.enforce_inventory_item_stock_ledger() FROM PUBLIC;

-- ------------------------------------------------------------------------------------------------
-- 9. Abertura do legado (backfill). Travas: nada de venda/movimento antigo correndo junto. RLS: o razão, o saldo da
-- unidade e as unidades não têm política para o migrador; sob FORCE ele não veria as linhas e a abertura pularia
-- produto em silêncio. Então: NO FORCE nas tabelas lidas/gravadas (o migrador é o dono), row_security off (se ainda
-- houver RLS no caminho, a consulta dá ERRO em vez de mentir), abertura, conferência e o FORCE de volta.
-- ------------------------------------------------------------------------------------------------
LOCK TABLE public.inventory_item_stock, public.inventory_stock_balances, public.inventory_stock_movements IN ACCESS EXCLUSIVE MODE;
LOCK TABLE public.business_units, public.catalog_items, public.catalog_item_variants, public.companies IN SHARE MODE;
ALTER TABLE public.companies NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.business_units NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.catalog_items NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.catalog_item_variants NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_item_stock NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_stock_balances NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_stock_movements NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.legacy_migration_reports NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_locations NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_location_balances NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_settings NO FORCE ROW LEVEL SECURITY;
SELECT pg_catalog.set_config('row_security', 'off', true);

-- 9a. Depósitos: "Depósito principal" por empresa e um por unidade de negócio, todos padrão de venda. "Empresa" = a de
-- companies OU a que tem saldo (inventory_item_stock e inventory_stock_balances não têm FK para companies: saldo de
-- empresa apagada também abre, no principal dela, em vez de travar a abertura ou sumir em silêncio).
CREATE TEMPORARY TABLE pg_temp.f5b1_scopes ON COMMIT DROP AS
SELECT company.tenant_id, company.id::text AS company_id FROM public.companies AS company
UNION
SELECT stock.tenant_id, stock.company_id FROM public.inventory_item_stock AS stock
UNION
SELECT unit_row.tenant_id, unit_row.company_id FROM public.inventory_stock_balances AS unit_row;
INSERT INTO public.inventory_locations (tenant_id, company_id, business_unit_id, code, name, is_default_for_sales, active, legacy_source, created_by, updated_by)
SELECT scope.tenant_id, scope.company_id, NULL, 'PRINCIPAL', 'Depósito principal', true, true, 'f5-b1-abertura', 'system:migracao-f5-b1', 'system:migracao-f5-b1'
  FROM pg_temp.f5b1_scopes AS scope
 ORDER BY scope.tenant_id, scope.company_id
ON CONFLICT (tenant_id, company_id, code) DO NOTHING;
INSERT INTO public.inventory_locations (tenant_id, company_id, business_unit_id, code, name, is_default_for_sales, active, legacy_source, created_by, updated_by)
SELECT unit.tenant_id, unit.company_id, unit.id, 'UN-' || unit.code, pg_catalog.left('Depósito ' || unit.name, 120), true, true, 'f5-b1-abertura',
       'system:migracao-f5-b1', 'system:migracao-f5-b1'
  FROM public.business_units AS unit
 ORDER BY unit.tenant_id, unit.company_id, unit.code
ON CONFLICT (tenant_id, company_id, code) DO NOTHING;
INSERT INTO public.inventory_settings (tenant_id, company_id, created_by, updated_by)
SELECT scope.tenant_id, scope.company_id, 'system:migracao-f5-b1', 'system:migracao-f5-b1'
  FROM pg_temp.f5b1_scopes AS scope
 ORDER BY scope.tenant_id, scope.company_id
ON CONFLICT (tenant_id, company_id) DO NOTHING;

-- 9b. Abertura por produto.
DO $f5b1_opening$
DECLARE
  v_actor constant text := 'system:migracao-f5-b1';
  v_product record;
  v_part record;
  v_unit record;
  v_principal uuid;
  v_value bigint;
  v_known boolean;
  v_units_total numeric(15,3);
  v_quantities numeric(15,3)[];
  v_locations uuid[];
  v_unit_ids uuid[];
  v_weights bigint[];
  v_shares bigint[];
  v_previous_stock numeric(15,3);
  v_previous_value bigint;
  v_index integer;
BEGIN
  FOR v_product IN
    SELECT scope.tenant_id, scope.company_id, scope.product_id,
           COALESCE(stock.stock, 0)::numeric(15,3) AS company_stock,
           (stock.id IS NOT NULL) AS has_stock_row,
           COALESCE(variant.cost_price, item.cost_price) AS cost_price
      FROM (
        SELECT stock_row.tenant_id, stock_row.company_id, stock_row.product_id
          FROM public.inventory_item_stock AS stock_row WHERE stock_row.stock > 0
        UNION
        SELECT unit_row.tenant_id, unit_row.company_id, unit_row.product_id
          FROM public.inventory_stock_balances AS unit_row WHERE unit_row.stock > 0
      ) AS scope
      LEFT JOIN public.inventory_item_stock AS stock
        ON stock.tenant_id = scope.tenant_id AND stock.company_id = scope.company_id AND stock.product_id = scope.product_id
      LEFT JOIN public.catalog_items AS item
        ON item.tenant_id = stock.tenant_id AND item.company_id = stock.company_id AND item.id = stock.item_id
      LEFT JOIN public.catalog_item_variants AS variant
        ON variant.tenant_id = stock.tenant_id AND variant.company_id = stock.company_id AND variant.id = stock.variant_id
     ORDER BY scope.tenant_id, scope.company_id, scope.product_id
  LOOP
    SELECT location.id INTO v_principal
      FROM public.inventory_locations AS location
     WHERE location.tenant_id = v_product.tenant_id AND location.company_id = v_product.company_id
       AND location.business_unit_id IS NULL AND location.code = 'PRINCIPAL';
    IF v_principal IS NULL THEN
      RAISE EXCEPTION 'DZ23_F5_RAZAO_DEFAULT_LOCATION_MISSING:%/%', v_product.tenant_id, v_product.company_id;
    END IF;

    SELECT COALESCE(sum(unit_row.stock), 0) INTO v_units_total
      FROM public.inventory_stock_balances AS unit_row
     WHERE unit_row.tenant_id = v_product.tenant_id AND unit_row.company_id = v_product.company_id
       AND unit_row.product_id = v_product.product_id AND unit_row.stock > 0;

    -- Partes da abertura, na ordem do rateio: principal primeiro, depois os depósitos das unidades por código.
    v_quantities := ARRAY[]::numeric(15,3)[];
    v_locations := ARRAY[]::uuid[];
    v_unit_ids := ARRAY[]::uuid[];
    IF v_units_total <= v_product.company_stock THEN
      IF v_product.company_stock - v_units_total > 0 THEN
        v_quantities := v_quantities || (v_product.company_stock - v_units_total);
        v_locations := v_locations || v_principal;
        v_unit_ids := v_unit_ids || NULL::uuid;
      END IF;
      FOR v_part IN
        SELECT location.id AS location_id, unit_row.business_unit_id, unit_row.stock
          FROM public.inventory_stock_balances AS unit_row
          JOIN public.inventory_locations AS location
            ON location.tenant_id = unit_row.tenant_id AND location.company_id = unit_row.company_id
           AND location.business_unit_id = unit_row.business_unit_id AND location.legacy_source = 'f5-b1-abertura'
         WHERE unit_row.tenant_id = v_product.tenant_id AND unit_row.company_id = v_product.company_id
           AND unit_row.product_id = v_product.product_id AND unit_row.stock > 0
         ORDER BY location.code, location.id
      LOOP
        v_quantities := v_quantities || v_part.stock;
        v_locations := v_locations || v_part.location_id;
        v_unit_ids := v_unit_ids || v_part.business_unit_id;
      END LOOP;
    ELSE
      -- Σ unidades > empresa (o PDV baixa só a empresa, P-05): tudo no principal; as unidades reabrem em zero por movimento.
      IF v_product.company_stock > 0 THEN
        v_quantities := v_quantities || v_product.company_stock;
        v_locations := v_locations || v_principal;
        v_unit_ids := v_unit_ids || NULL::uuid;
      END IF;
      FOR v_unit IN
        SELECT unit_row.business_unit_id, unit_row.stock
          FROM public.inventory_stock_balances AS unit_row
         WHERE unit_row.tenant_id = v_product.tenant_id AND unit_row.company_id = v_product.company_id
           AND unit_row.product_id = v_product.product_id AND unit_row.stock > 0
         ORDER BY unit_row.business_unit_id
      LOOP
        INSERT INTO public.inventory_stock_movements (id, tenant_id, company_id, product_id, movement_type, quantity, previous_stock, resulting_stock,
            business_unit_id, previous_unit_stock, resulting_unit_stock, origin_kind, origin_id, origin_line_id, reason, effect_key, created_by, created_at)
        VALUES (pg_catalog.gen_random_uuid(), v_product.tenant_id, v_product.company_id, v_product.product_id, 'adjustment', 0,
            v_product.company_stock, v_product.company_stock, v_unit.business_unit_id, v_unit.stock, 0,
            'abertura_legado', v_unit.business_unit_id::text, v_product.product_id::text,
            'Abertura do razão v2 (F5): saldo da unidade reaberto em zero porque a soma das unidades passou do saldo da empresa; o saldo da empresa ficou no Depósito principal. Mova para a unidade por transferência.',
            'f5-b1-reabertura-unidade:' || v_product.product_id::text || ':' || v_unit.business_unit_id::text, v_actor, pg_catalog.now());
        UPDATE public.inventory_stock_balances AS unit_row
           SET stock = 0, updated_by = v_actor, updated_at = pg_catalog.now()
         WHERE unit_row.tenant_id = v_product.tenant_id AND unit_row.company_id = v_product.company_id
           AND unit_row.business_unit_id = v_unit.business_unit_id AND unit_row.product_id = v_product.product_id;
      END LOOP;
    END IF;

    IF COALESCE(array_length(v_quantities, 1), 0) = 0 THEN
      CONTINUE;
    END IF;

    -- Valor de abertura da empresa (NBR 5891), repartido entre os depósitos pelo maior resto sobre as quantidades.
    v_known := v_product.cost_price IS NOT NULL AND v_product.cost_price > 0;
    v_value := CASE WHEN v_known THEN dz23_private.round_half_even_cents(v_product.company_stock * v_product.cost_price * 100) ELSE 0 END;
    v_weights := ARRAY(SELECT (quantity * 1000)::bigint FROM unnest(v_quantities) WITH ORDINALITY AS part(quantity, position) ORDER BY part.position);
    v_shares := dz23_private.allocate_cents_largest_remainder(v_value, v_weights);

    v_previous_stock := 0;
    v_previous_value := 0;
    FOR v_index IN 1..array_length(v_quantities, 1) LOOP
      INSERT INTO public.inventory_stock_movements (id, tenant_id, company_id, product_id, movement_type, quantity, previous_stock, resulting_stock,
          business_unit_id, previous_unit_stock, resulting_unit_stock, location_id, lot_id, value_cents, previous_value_cents, resulting_value_cents,
          origin_kind, origin_id, origin_line_id, fingerprint, reason, effect_key, created_by, created_at)
      VALUES (pg_catalog.gen_random_uuid(), v_product.tenant_id, v_product.company_id, v_product.product_id, 'opening_balance', v_quantities[v_index],
          v_previous_stock, v_previous_stock + v_quantities[v_index],
          v_unit_ids[v_index], CASE WHEN v_unit_ids[v_index] IS NULL THEN NULL ELSE 0 END,
          CASE WHEN v_unit_ids[v_index] IS NULL THEN NULL ELSE v_quantities[v_index] END,
          v_locations[v_index], NULL, v_shares[v_index], v_previous_value, v_previous_value + v_shares[v_index],
          'abertura_legado', v_locations[v_index]::text, v_product.product_id::text,
          pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.jsonb_build_object(
            'kind', 'opening_balance', 'productId', v_product.product_id, 'locationId', v_locations[v_index], 'lotId', NULL,
            'qtyMilli', v_weights[v_index], 'valueCents', v_shares[v_index],
            'origin', pg_catalog.jsonb_build_object('kind', 'abertura_legado', 'id', v_locations[v_index], 'lineId', v_product.product_id))::text, 'UTF8')), 'hex'),
          CASE WHEN v_known THEN 'Abertura do estoque (F5): saldo do caminho antigo ao custo do catálogo'
               ELSE 'Abertura do estoque (F5): saldo do caminho antigo sem custo no catálogo (custo desconhecido; lance uma entrada com custo)' END,
          'opening:' || v_product.product_id::text || ':' || v_locations[v_index]::text, v_actor, pg_catalog.now());
      INSERT INTO public.inventory_location_balances (tenant_id, company_id, location_id, product_id, lot_id, on_hand, created_by, updated_by)
      VALUES (v_product.tenant_id, v_product.company_id, v_locations[v_index], v_product.product_id, NULL, v_quantities[v_index], v_actor, v_actor);
      v_previous_stock := v_previous_stock + v_quantities[v_index];
      v_previous_value := v_previous_value + v_shares[v_index];
    END LOOP;

    UPDATE public.inventory_item_stock AS stock
       SET stock_value_cents = v_value, cost_unknown = NOT v_known, updated_by = v_actor, updated_at = pg_catalog.now()
     WHERE stock.tenant_id = v_product.tenant_id AND stock.company_id = v_product.company_id AND stock.product_id = v_product.product_id;
  END LOOP;
END
$f5b1_opening$;

-- 9c. Relatório por empresa (as mesmas do 9a; o que a abertura fez e o que a pessoa precisa olhar; sem dado pessoal).
INSERT INTO public.legacy_migration_reports AS report (tenant_id, company_id, migration, counts, not_migrated, not_migrated_count, warnings, created_by, updated_by)
SELECT company.tenant_id, company.company_id, '20261213000200_f5_razao_de_estoque_v2',
       pg_catalog.jsonb_build_object(
         'depositosCriados', (SELECT pg_catalog.count(*) FROM public.inventory_locations AS location
                               WHERE location.tenant_id = company.tenant_id AND location.company_id = company.company_id AND location.legacy_source = 'f5-b1-abertura'),
         'produtosAbertos', (SELECT pg_catalog.count(DISTINCT movement.product_id) FROM public.inventory_stock_movements AS movement
                              WHERE movement.tenant_id = company.tenant_id AND movement.company_id = company.company_id
                                AND movement.movement_type = 'opening_balance' AND movement.created_by = 'system:migracao-f5-b1'),
         'movimentosDeAbertura', (SELECT pg_catalog.count(*) FROM public.inventory_stock_movements AS movement
                                   WHERE movement.tenant_id = company.tenant_id AND movement.company_id = company.company_id
                                     AND movement.movement_type = 'opening_balance' AND movement.created_by = 'system:migracao-f5-b1'),
         'valorAberturaCents', (SELECT COALESCE(pg_catalog.sum(stock.stock_value_cents), 0) FROM public.inventory_item_stock AS stock
                                 WHERE stock.tenant_id = company.tenant_id AND stock.company_id = company.company_id),
         'produtosCustoDesconhecido', (SELECT pg_catalog.count(*) FROM public.inventory_item_stock AS stock
                                        WHERE stock.tenant_id = company.tenant_id AND stock.company_id = company.company_id AND stock.cost_unknown),
         'produtosUnidadesMaiorQueEmpresa', (SELECT pg_catalog.count(DISTINCT movement.product_id) FROM public.inventory_stock_movements AS movement
                                              WHERE movement.tenant_id = company.tenant_id AND movement.company_id = company.company_id
                                                AND movement.effect_key LIKE 'f5-b1-reabertura-unidade:%' AND movement.created_by = 'system:migracao-f5-b1')),
       '[]'::jsonb, 0,
       COALESCE((SELECT pg_catalog.jsonb_agg(warning.item ORDER BY warning.kind, warning.product) FROM (
           SELECT 'custo_desconhecido' AS kind, stock.product_id::text AS product,
                  pg_catalog.jsonb_build_object('tipo', 'custo_desconhecido', 'productId', stock.product_id::text, 'quantidade', stock.stock::text,
                    'proximaAcao', 'Lance uma entrada com o custo certo (ou ajuste o custo do catálogo e faça a correção pela entrada manual).') AS item
             FROM public.inventory_item_stock AS stock
            WHERE stock.tenant_id = company.tenant_id AND stock.company_id = company.company_id AND stock.cost_unknown
           UNION ALL
           SELECT 'unidades_maior_que_empresa', movement.product_id::text,
                  pg_catalog.jsonb_build_object('tipo', 'unidades_maior_que_empresa', 'productId', movement.product_id::text,
                    'saldoEmpresa', pg_catalog.min(movement.previous_stock)::text, 'somaUnidades', pg_catalog.sum(movement.previous_unit_stock)::numeric(15,3)::text,
                    'proximaAcao', 'O saldo da empresa ficou no Depósito principal; mova para a unidade por uma transferência (auditada).')
             FROM public.inventory_stock_movements AS movement
            WHERE movement.tenant_id = company.tenant_id AND movement.company_id = company.company_id
              AND movement.effect_key LIKE 'f5-b1-reabertura-unidade:%' AND movement.created_by = 'system:migracao-f5-b1'
            GROUP BY movement.product_id
         ) AS warning), '[]'::jsonb),
       'system:migracao-f5-b1', 'system:migracao-f5-b1'
  FROM pg_temp.f5b1_scopes AS company
 ORDER BY company.tenant_id, company.company_id
ON CONFLICT (tenant_id, company_id, migration) DO UPDATE
   SET counts = EXCLUDED.counts, not_migrated = EXCLUDED.not_migrated, not_migrated_count = EXCLUDED.not_migrated_count,
       warnings = EXCLUDED.warnings, updated_by = EXCLUDED.updated_by, updated_at = pg_catalog.now();

-- 9d. Conferência da abertura (ainda sem RLS no caminho): empresa = Σ depósitos = Σ razão novo; valor = Σ valores do
-- razão novo; saldo zero ⇒ valor zero; unidade = Σ depósitos da unidade; padrão de venda por empresa e por unidade.
DO $f5b1_opening_check$
DECLARE
  v_bad text;
BEGIN
  SELECT pg_catalog.format('%s/%s/%s', stock.tenant_id, stock.company_id, stock.product_id) INTO v_bad
    FROM public.inventory_item_stock AS stock
   WHERE stock.stock <> COALESCE((SELECT pg_catalog.sum(balance.on_hand) FROM public.inventory_location_balances AS balance
                                   WHERE balance.tenant_id = stock.tenant_id AND balance.company_id = stock.company_id AND balance.product_id = stock.product_id), 0)
      OR stock.stock <> COALESCE((SELECT pg_catalog.sum(movement.quantity) FROM public.inventory_stock_movements AS movement
                                   WHERE movement.tenant_id = stock.tenant_id AND movement.company_id = stock.company_id
                                     AND movement.product_id = stock.product_id AND movement.location_id IS NOT NULL), 0)
      OR stock.stock_value_cents <> COALESCE((SELECT pg_catalog.sum(movement.value_cents) FROM public.inventory_stock_movements AS movement
                                   WHERE movement.tenant_id = stock.tenant_id AND movement.company_id = stock.company_id
                                     AND movement.product_id = stock.product_id AND movement.location_id IS NOT NULL), 0)
      OR (stock.stock = 0 AND stock.stock_value_cents <> 0)
   LIMIT 1;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F5_RAZAO_OPENING_MISMATCH:empresa:%', v_bad;
  END IF;

  SELECT pg_catalog.format('%s/%s/%s/%s', unit_row.tenant_id, unit_row.company_id, unit_row.business_unit_id, unit_row.product_id) INTO v_bad
    FROM public.inventory_stock_balances AS unit_row
   WHERE unit_row.stock <> COALESCE((SELECT pg_catalog.sum(balance.on_hand)
                                       FROM public.inventory_location_balances AS balance
                                       JOIN public.inventory_locations AS location ON location.id = balance.location_id
                                      WHERE balance.tenant_id = unit_row.tenant_id AND balance.company_id = unit_row.company_id
                                        AND balance.product_id = unit_row.product_id AND location.business_unit_id = unit_row.business_unit_id), 0)
   LIMIT 1;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F5_RAZAO_OPENING_MISMATCH:unidade:%', v_bad;
  END IF;

  SELECT pg_catalog.format('%s/%s', company.tenant_id, company.id) INTO v_bad
    FROM public.companies AS company
   WHERE NOT EXISTS (SELECT 1 FROM public.inventory_locations AS location
                      WHERE location.tenant_id = company.tenant_id AND location.company_id = company.id::text
                        AND location.business_unit_id IS NULL AND location.is_default_for_sales AND location.active)
   LIMIT 1;
  IF v_bad IS NULL THEN
    SELECT pg_catalog.format('%s/%s/%s', unit.tenant_id, unit.company_id, unit.id) INTO v_bad
      FROM public.business_units AS unit
     WHERE NOT EXISTS (SELECT 1 FROM public.inventory_locations AS location
                        WHERE location.tenant_id = unit.tenant_id AND location.company_id = unit.company_id
                          AND location.business_unit_id = unit.id AND location.is_default_for_sales AND location.active)
     LIMIT 1;
  END IF;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F5_RAZAO_DEFAULT_LOCATION_MISSING:%', v_bad;
  END IF;
END
$f5b1_opening_check$;

-- O saldo do depósito × lote da abertura confere AGORA (o gatilho adiado dispara aqui; depois não há evento pendente
-- para o ALTER TABLE do FORCE).
SET CONSTRAINTS public.trg_inventory_location_balances_ledger IMMEDIATE;
SET CONSTRAINTS public.trg_inventory_location_balances_ledger DEFERRED;

SET LOCAL row_security TO DEFAULT;
ALTER TABLE public.companies FORCE ROW LEVEL SECURITY;
ALTER TABLE public.business_units FORCE ROW LEVEL SECURITY;
ALTER TABLE public.catalog_items FORCE ROW LEVEL SECURITY;
ALTER TABLE public.catalog_item_variants FORCE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_item_stock FORCE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_stock_balances FORCE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_stock_movements FORCE ROW LEVEL SECURITY;
ALTER TABLE public.legacy_migration_reports FORCE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_locations FORCE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_location_balances FORCE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_settings FORCE ROW LEVEL SECURITY;

-- O gatilho adiado do saldo da empresa volta, agora também sobre o valor (a abertura gravou o valor antes dele).
CREATE CONSTRAINT TRIGGER trg_inventory_item_stock_ledger AFTER INSERT OR UPDATE OF stock, stock_value_cents ON public.inventory_item_stock
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION dz23_private.enforce_inventory_item_stock_ledger();

-- ------------------------------------------------------------------------------------------------
-- Conferência final: falha (e desfaz tudo) se o resultado não for o esperado.
-- ------------------------------------------------------------------------------------------------
DO $f5b1_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_table text;
  v_expected text[];
  v_found text[];
  v_function text;
  v_privileges record;
BEGIN
  -- RLS ligado e forçado: tabelas novas, o razão e as tabelas que a abertura destravou.
  FOREACH v_table IN ARRAY ARRAY['inventory_locations', 'inventory_lots', 'inventory_location_balances', 'inventory_reservations', 'inventory_blocks',
      'inventory_settings', 'inventory_stock_movements', 'inventory_stock_balances', 'inventory_item_stock', 'business_units', 'catalog_items',
      'catalog_item_variants', 'companies', 'legacy_migration_reports'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS class_row
                    WHERE class_row.oid = pg_catalog.to_regclass('public.' || v_table) AND class_row.relrowsecurity AND class_row.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F5_RAZAO_RLS:%', v_table;
    END IF;
  END LOOP;

  -- Políticas exatas das tabelas novas.
  FOREACH v_table IN ARRAY ARRAY['inventory_locations', 'inventory_lots', 'inventory_location_balances', 'inventory_reservations', 'inventory_settings'] LOOP
    v_expected := ARRAY[v_table || '_app_insert', v_table || '_app_select', v_table || '_app_update', v_table || '_migrator'];
    SELECT pg_catalog.array_agg(policy.polname::text ORDER BY policy.polname) INTO v_found
      FROM pg_catalog.pg_policy AS policy WHERE policy.polrelid = pg_catalog.to_regclass('public.' || v_table);
    IF v_found IS DISTINCT FROM v_expected THEN
      RAISE EXCEPTION 'DZ23_F5_RAZAO_POLICIES:%:%', v_table, v_found;
    END IF;
  END LOOP;
  SELECT pg_catalog.array_agg(policy.polname::text ORDER BY policy.polname) INTO v_found
    FROM pg_catalog.pg_policy AS policy WHERE policy.polrelid = 'public.inventory_blocks'::pg_catalog.regclass;
  IF v_found IS DISTINCT FROM ARRAY['inventory_blocks_app_insert', 'inventory_blocks_app_select', 'inventory_blocks_migrator'] THEN
    RAISE EXCEPTION 'DZ23_F5_RAZAO_POLICIES:inventory_blocks:%', v_found;
  END IF;

  -- Privilégios efetivos do app (SELECT/INSERT/UPDATE esperados; nunca DELETE/TRUNCATE) e nada para PUBLIC.
  FOR v_privileges IN
    SELECT expected.name, expected.can_update,
           pg_catalog.has_table_privilege('dz23_app', 'public.' || expected.name, 'SELECT') AS can_select_now,
           pg_catalog.has_table_privilege('dz23_app', 'public.' || expected.name, 'INSERT') AS can_insert_now,
           pg_catalog.has_table_privilege('dz23_app', 'public.' || expected.name, 'UPDATE') AS can_update_now,
           pg_catalog.has_table_privilege('dz23_app', 'public.' || expected.name, 'DELETE') AS can_delete_now,
           pg_catalog.has_table_privilege('dz23_app', 'public.' || expected.name, 'TRUNCATE') AS can_truncate_now,
           EXISTS (SELECT 1 FROM pg_catalog.pg_class AS class_row, pg_catalog.aclexplode(class_row.relacl) AS acl
                    WHERE class_row.oid = pg_catalog.to_regclass('public.' || expected.name) AND acl.grantee = 0) AS public_grant
      FROM (VALUES ('inventory_locations', true), ('inventory_lots', true), ('inventory_location_balances', true), ('inventory_reservations', true),
                   ('inventory_blocks', false), ('inventory_settings', true), ('inventory_stock_movements', false)) AS expected(name, can_update)
  LOOP
    IF NOT v_privileges.can_select_now OR NOT v_privileges.can_insert_now OR v_privileges.can_update_now <> v_privileges.can_update
       OR v_privileges.can_delete_now OR v_privileges.can_truncate_now OR v_privileges.public_grant THEN
      RAISE EXCEPTION 'DZ23_F5_RAZAO_PRIVILEGE:%', v_privileges.name;
    END IF;
  END LOOP;

  -- Gatilhos ligados: só-inserção do razão e dos bloqueios, guarda do depósito, gatilhos adiados (empresa com o valor).
  FOR v_table IN
    SELECT expected.trigger_name FROM (VALUES
        ('public.inventory_stock_movements', 'trg_inventory_stock_movements_append_only'),
        ('public.inventory_stock_movements', 'trg_inventory_stock_movements_no_truncate'),
        ('public.inventory_stock_movements', 'trg_inventory_stock_movements_location_guard'),
        ('public.inventory_blocks', 'trg_inventory_blocks_append_only'),
        ('public.inventory_blocks', 'trg_inventory_blocks_no_truncate'),
        ('public.inventory_blocks', 'trg_inventory_blocks_release_guard'),
        ('public.inventory_locations', 'trg_inventory_locations_guard'),
        ('public.inventory_lots', 'trg_inventory_lots_guard'),
        ('public.inventory_location_balances', 'trg_inventory_location_balances_guard'),
        ('public.inventory_reservations', 'trg_inventory_reservations_guard'),
        ('public.inventory_settings', 'trg_inventory_settings_guard')
      ) AS expected(table_name, trigger_name)
     WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS trigger_row
                        WHERE trigger_row.tgrelid = pg_catalog.to_regclass(expected.table_name) AND trigger_row.tgname = expected.trigger_name
                          AND trigger_row.tgenabled = 'O')
  LOOP
    RAISE EXCEPTION 'DZ23_F5_RAZAO_TRIGGER:%', v_table;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS trigger_row
                  WHERE trigger_row.tgrelid = 'public.inventory_item_stock'::pg_catalog.regclass AND trigger_row.tgname = 'trg_inventory_item_stock_ledger'
                    AND trigger_row.tgenabled = 'O' AND trigger_row.tgdeferrable AND trigger_row.tginitdeferred
                    AND (SELECT pg_catalog.array_agg(attribute.attname::text ORDER BY attribute.attname)
                           FROM pg_catalog.pg_attribute AS attribute
                          WHERE attribute.attrelid = trigger_row.tgrelid AND attribute.attnum = ANY (trigger_row.tgattr::int2[]))
                        = ARRAY['stock', 'stock_value_cents']) THEN
    RAISE EXCEPTION 'DZ23_F5_RAZAO_TRIGGER:trg_inventory_item_stock_ledger';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS trigger_row
                  WHERE trigger_row.tgrelid = 'public.inventory_location_balances'::pg_catalog.regclass
                    AND trigger_row.tgname = 'trg_inventory_location_balances_ledger'
                    AND trigger_row.tgenabled = 'O' AND trigger_row.tgdeferrable AND trigger_row.tginitdeferred) THEN
    RAISE EXCEPTION 'DZ23_F5_RAZAO_TRIGGER:trg_inventory_location_balances_ledger';
  END IF;

  -- Funções novas: SECURITY INVOKER, dono dz23_migrator, search_path fixo e sem EXECUTE para PUBLIC nem para o app.
  FOR v_function IN
    SELECT expected.signature FROM (VALUES
        ('dz23_private.round_half_even_cents(numeric)'),
        ('dz23_private.allocate_cents_largest_remainder(bigint, bigint[])'),
        ('dz23_private.inventory_reject_mutation()'),
        ('dz23_private.inventory_location_guard()'),
        ('dz23_private.inventory_lot_guard()'),
        ('dz23_private.inventory_balance_guard()'),
        ('dz23_private.inventory_reservation_guard()'),
        ('dz23_private.inventory_block_release_guard()'),
        ('dz23_private.inventory_settings_guard()'),
        ('dz23_private.enforce_inventory_location_balance_ledger()'),
        ('dz23_private.inventory_movement_location_guard()'),
        ('dz23_private.enforce_inventory_item_stock_ledger()')
      ) AS expected(signature)
     WHERE NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc AS function_row
        WHERE function_row.oid = pg_catalog.to_regprocedure(expected.signature)
          AND NOT function_row.prosecdef
          AND function_row.proowner = v_migrator
          AND function_row.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (function_row.proconfig)
          AND NOT pg_catalog.has_function_privilege('public', function_row.oid, 'EXECUTE')
          AND NOT pg_catalog.has_function_privilege('dz23_app', function_row.oid, 'EXECUTE'))
  LOOP
    RAISE EXCEPTION 'DZ23_F5_RAZAO_FUNCTION_UNSAFE:%', v_function;
  END LOOP;

  -- Dono (proowner) de TODA função SECURITY DEFINER dos esquemas da aplicação: dz23_migrator.
  SELECT pg_catalog.format('%I.%I(%s)', n.nspname, p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid))
    INTO v_function
    FROM pg_catalog.pg_proc AS p
    JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
   WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')
     AND p.proowner IS DISTINCT FROM v_migrator
   LIMIT 1;
  IF v_function IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F5_RAZAO_SECURITY_DEFINER_OWNER:%', v_function;
  END IF;
END
$f5b1_check$;

SET LOCAL search_path TO DEFAULT;
