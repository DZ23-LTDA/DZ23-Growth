-- F5-L1 (REQ-F5-114, 054, 105, 123; ADR-0007 §2.1 e P-06; ADR-0008 §2.1, §2.5 (5) e §8): corte do caminho antigo de
-- compras, agenda, PDV em reais e estoque sem depósito. Migração para a frente (contract SEM apagar nada); roda na
-- transação do motor, como dz23_migrator. Nenhuma coluna, tabela ou registro antigo é apagado: o JSON antigo continua
-- legível ("Registros do sistema anterior") e as colunas em reais do PDV ficam, só leitura, para o down/ e a auditoria.
--
--   1. Pedidos de compra do JSON antigo (workspace_records, recurso purchases) ABERTOS (Rascunho, Enviado) → purchase_orders
--      com o MESMO id, legacy_source = 'workspace', número da sequência da empresa (PC-000001…), uma linha com o produto do
--      catálogo, condição à vista (0 dia, 100%) e o depósito padrão da unidade do pedido (sem unidade, o da empresa).
--      Rascunho → rascunho; Enviado → aguardando_aprovacao (NINGUÉM aprova por migração: regra 6, a pessoa aprova com a
--      prévia). Os fechados (Recebido, Cancelado) ficam só na leitura antiga. Não converte (com o motivo no relatório):
--      sem fornecedor, fornecedor sem o papel de fornecedor ou de outra empresa, sem item do catálogo (ou que não é
--      produto), quantidade ou custo fora do formato (até 3 casas na quantidade, centavos exatos no custo), unidade de
--      negócio preenchida fora do formato (unidade_invalida; nunca cai no depósito da empresa), sem depósito padrão ativo,
--      ou qualquer outra recusa do banco, inclusive valor além do bigint (dados_invalidos). Idempotente pelo id (rodar de
--      novo não duplica).
--   2. Agendamentos do JSON antigo (recurso calendar) → appointments, pela função da E2
--      (dz23_private.f5_appointments_backfill_legacy, idempotente; P-E6-e), ANTES de recusar escrita no recurso.
--   3. Gatilho trg_workspace_records_f5_retired_resources: INSERT/UPDATE/DELETE de purchases ou calendar (inclusive trocar
--      o recurso de/para um deles) é recusado com WORKSPACE_RESOURCE_MOVED (42501) e o caminho novo, para todo papel de
--      execução. Só o migrador passa (manutenção, reversão e a limpeza da LGPD, que roda como dono); a remoção lógica de
--      linha de DEMONSTRAÇÃO (só deleted_at) continua (DELETE /api/demo-data). A leitura não muda.
--   4. PDV (ADR-0008 §2.5 (5)): os gatilhos de convivência reais ↔ centavos (trg_<tabela>_money_sync da D1) dão lugar a
--      trg_<tabela>_money_readonly: gravar a coluna antiga em reais é recusado (POS_LEGACY_MONEY_COLUMN_READ_ONLY, 42501);
--      a coluna em centavos continua calculando a antiga (exata), que fica NOT NULL onde era. Varredura que prova zero
--      escrita: teste estático (backend/tests/f5-corte-legado.test.ts, nenhuma instrução do código grava a coluna antiga)
--      + integração (venda, turno e movimento de caixa pelo caminho novo continuam gravando). O migrador conserva a regra
--      antiga (só a antiga → calcula a nova), para a manutenção e o down/.
--   5. PDV (ADR-0008 §2.1/§8): pos_cash_registers.terminal_id NOT NULL; o gatilho de preenchimento do terminal
--      (trg_pos_cash_registers_terminal, que criava o "Caixa 1") sai e dá lugar a trg_pos_cash_registers_terminal_check,
--      que só confere (terminal da empresa, ativo e da mesma unidade do turno). As funções antigas ficam para o down/.
--   6. Estoque (ADR-0007 §2.1): trg_inventory_stock_movements_location_required recusa movimento novo SEM depósito
--      (INVENTORY_LOCATION_REQUIRED, 23514) para todo papel de execução; os movimentos legados já gravados ficam. E o CHECK
--      inventory_item_stock_zero_value_check (stock > 0 OR stock_value_cents = 0), que até aqui só o gatilho do caminho novo
--      conferia, entra NOT VALID e é validado (VALIDATE CONSTRAINT); linha que o viole PARA a migração com a contagem.
--   7. Relatório por empresa em public.legacy_migration_reports (migration '20261213001200'): pedidos abertos migrados, já
--      migrados, não migrados, fechados que ficam só na leitura antiga; agendamentos convertidos, já convertidos e não
--      convertidos; e a lista do que não converteu (tipo, id do registro antigo e motivo). Nada é ajustado em silêncio.
--
-- RLS: workspace_records, parties, catalog_items, inventory_locations, appointments e as tabelas de compras têm política do
-- migrador. pos_cash_registers não tem: o FORCE é desligado só nesta transação para a conferência dos turnos sem terminal
-- e religado antes do fim (o bloco final confere).
-- Tamanho: o SET NOT NULL e o VALIDATE leem pos_cash_registers e inventory_item_stock inteiras (tabelas pequenas: tudo
-- local, GOAL §33); com volume real, janela sem caixa aberto (o ALTER TABLE trava escrita no turno durante a leitura).
-- lock_timeout curto: falha rápido em vez de parar a API. Reversão manual: scripts/down/20261213001200_f5_corte_legado.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f5l1_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_CORTE_LEGADO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.workspace_records', 'public.purchase_orders', 'public.purchase_order_lines',
    'public.purchase_order_events', 'public.purchase_sequences', 'public.appointments', 'public.inventory_locations',
    'public.inventory_item_stock', 'public.inventory_stock_movements', 'public.pos_cash_registers', 'public.pos_terminals',
    'public.legacy_migration_reports'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F5_CORTE_LEGADO_DEPENDENCY_MISSING:%', dependency
        USING HINT = 'As migrações da F5 até a 20261213001100 precisam estar aplicadas.';
    END IF;
  END LOOP;
  IF pg_catalog.to_regprocedure('dz23_private.f5_appointments_backfill_legacy()') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.f5_pos_money_columns_sync()') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.f5_pos_register_terminal()') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.round_half_even_cents(numeric)') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F5_CORTE_LEGADO_DEPENDENCY_MISSING:%', 'funções da F5 (agenda 000400, PDV 000300, razão 000200)';
  END IF;
END
$f5l1_role$;

-- Sem gravação concorrente no JSON antigo enquanto a migração lê e corta (as escritas esperam; lock_timeout de 5 s).
LOCK TABLE public.workspace_records IN SHARE ROW EXCLUSIVE MODE;

-- ------------------------------------------------------------------------------------------------
-- 1. Pedidos de compra abertos do JSON antigo → purchase_orders (mesmo id). Resultado linha a linha numa tabela temporária
--    desta transação (vira o relatório da seção 7).
-- ------------------------------------------------------------------------------------------------
CREATE TEMPORARY TABLE f5l1_purchases (
  tenant_id text NOT NULL,
  company_id text NOT NULL,
  legacy_record_id uuid NOT NULL,
  outcome text NOT NULL,
  reason text
);

DO $f5l1_purchases$
DECLARE
  v_record record;
  v_status text;
  v_target text;
  v_supplier uuid;
  v_product uuid;
  v_product_name text;
  v_product_unit text;
  v_product_type text;
  v_unit uuid;
  v_location uuid;
  v_qty numeric(15,3);
  v_price bigint;
  v_line bigint;
  v_sequence bigint;
  v_actor text;
  v_reason text;
  v_created timestamp with time zone;
BEGIN
  FOR v_record IN
    SELECT w.id, w.tenant_id, w.company_id, w.data, w.created_by, w.created_at, w.updated_at
      FROM public.workspace_records AS w
     WHERE w.resource = 'purchases' AND w.deleted_at IS NULL
     ORDER BY w.tenant_id, w.company_id, w.created_at, w.id
  LOOP
    v_reason := NULL;
    v_status := pg_catalog.btrim(COALESCE(v_record.data ->> 'status', ''));
    IF v_status NOT IN ('Rascunho', 'Enviado') THEN
      -- Recebido, Cancelado (ou estado desconhecido): fica só na leitura antiga.
      INSERT INTO pg_temp.f5l1_purchases VALUES (v_record.tenant_id, v_record.company_id, v_record.id, 'fechado_so_leitura', NULLIF(v_status, ''));
      CONTINUE;
    END IF;
    PERFORM 1 FROM public.purchase_orders AS o
      WHERE o.tenant_id = v_record.tenant_id AND o.company_id = v_record.company_id AND o.id = v_record.id;
    IF FOUND THEN
      INSERT INTO pg_temp.f5l1_purchases VALUES (v_record.tenant_id, v_record.company_id, v_record.id, 'ja_migrado', NULL);
      CONTINUE;
    END IF;

    v_target := CASE v_status WHEN 'Rascunho' THEN 'rascunho' ELSE 'aguardando_aprovacao' END;
    v_supplier := NULL; v_product := NULL; v_product_name := NULL; v_product_unit := NULL; v_product_type := NULL;
    v_unit := NULL; v_location := NULL; v_qty := NULL; v_price := NULL;

    -- Fornecedor: pessoa DESTA empresa, viva e com o papel de fornecedor (a regra do gatilho do pedido).
    IF NULLIF(pg_catalog.btrim(COALESCE(v_record.data ->> 'supplierId', '')), '') IS NULL THEN
      v_reason := 'sem_fornecedor';
    ELSIF (v_record.data ->> 'supplierId') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      v_reason := 'fornecedor_invalido';
    ELSE
      SELECT p.id INTO v_supplier FROM public.parties AS p
       WHERE p.tenant_id = v_record.tenant_id AND p.company_id = v_record.company_id AND p.id = (v_record.data ->> 'supplierId')::uuid
         AND p.deleted_at IS NULL AND p.roles @> ARRAY['supplier'::text];
      IF v_supplier IS NULL THEN
        v_reason := 'fornecedor_invalido';
      END IF;
    END IF;

    -- Produto: item do catálogo DESTA empresa, vivo e do tipo produto.
    IF v_reason IS NULL THEN
      IF COALESCE(v_record.data ->> 'productId', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        v_reason := 'sem_item_do_catalogo';
      ELSE
        SELECT i.id, i.name, i.unit, i.type INTO v_product, v_product_name, v_product_unit, v_product_type
          FROM public.catalog_items AS i
         WHERE i.tenant_id = v_record.tenant_id AND i.company_id = v_record.company_id AND i.id = (v_record.data ->> 'productId')::uuid
           AND i.deleted_at IS NULL;
        IF v_product IS NULL THEN
          v_reason := 'sem_item_do_catalogo';
        ELSIF v_product_type IS DISTINCT FROM 'produto' THEN
          v_reason := 'item_nao_e_produto';
        END IF;
      END IF;
    END IF;

    -- Quantidade (até 3 casas, > 0) e custo unitário (reais com até 2 casas, ≥ 0): nada é arredondado em silêncio.
    IF v_reason IS NULL THEN
      IF COALESCE(v_record.data ->> 'quantity', '') !~ '^[0-9]{1,12}(\.[0-9]{1,3})?$' OR (v_record.data ->> 'quantity')::numeric <= 0 THEN
        v_reason := 'quantidade_invalida';
      ELSIF COALESCE(v_record.data ->> 'unitCost', '') !~ '^[0-9]{1,12}(\.[0-9]{1,2})?$' THEN
        v_reason := 'custo_invalido';
      ELSE
        v_qty := (v_record.data ->> 'quantity')::numeric(15,3);
        v_price := ((v_record.data ->> 'unitCost')::numeric * 100)::bigint;
      END IF;
    END IF;

    -- Depósito: o padrão de venda ativo da unidade do pedido (unidade desta empresa) ou, sem unidade (campo ausente ou vazio),
    -- o da empresa. Unidade preenchida fora do formato NÃO cai no depósito da empresa: vai ao relatório (unidade_invalida).
    IF v_reason IS NULL THEN
      IF NULLIF(pg_catalog.btrim(COALESCE(v_record.data ->> 'businessUnitId', '')), '') IS NULL THEN
        v_unit := NULL;
      ELSIF (v_record.data ->> 'businessUnitId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        v_unit := (v_record.data ->> 'businessUnitId')::uuid;
      ELSE
        v_reason := 'unidade_invalida';
      END IF;
    END IF;
    IF v_reason IS NULL THEN
      SELECT l.id INTO v_location FROM public.inventory_locations AS l
       WHERE l.tenant_id = v_record.tenant_id AND l.company_id = v_record.company_id AND l.is_default_for_sales AND l.active
         AND l.business_unit_id IS NOT DISTINCT FROM v_unit
       ORDER BY l.id LIMIT 1;
      IF v_location IS NULL THEN
        v_reason := 'sem_deposito';
      END IF;
    END IF;

    IF v_reason IS NULL THEN
      v_created := v_record.created_at;
      BEGIN
        -- Dentro do bloco: valor extremo (quantidade × custo além do bigint, 22003) vira dados_invalidos, sem parar a migração.
        v_line := dz23_private.round_half_even_cents(v_qty * v_price::numeric);
        v_actor := pg_catalog.left(COALESCE(NULLIF(pg_catalog.btrim(v_record.created_by), ''), 'system:migracao-f5-l1'), 200);
        INSERT INTO public.purchase_sequences AS seq (tenant_id, company_id, kind, next_value)
        VALUES (v_record.tenant_id, v_record.company_id, 'pedido_compra', 2)
        ON CONFLICT (tenant_id, company_id, kind) DO UPDATE SET next_value = seq.next_value + 1, updated_at = pg_catalog.now()
        RETURNING seq.next_value - 1 INTO v_sequence;
        INSERT INTO public.purchase_orders (id, tenant_id, company_id, number, sequence_number, status, supplier_party_id, business_unit_id,
          location_id, payment_terms, goods_cents, total_cents, notes, version, submitted_at, submitted_by, legacy_source,
          created_at, updated_at, created_by, updated_by)
        VALUES (v_record.id, v_record.tenant_id, v_record.company_id,
          'PC-' || CASE WHEN pg_catalog.length(v_sequence::text) >= 6 THEN v_sequence::text ELSE pg_catalog.lpad(v_sequence::text, 6, '0') END,
          v_sequence, v_target, v_supplier, v_unit, v_location, '[{"days": 0, "percentPpm": 1000000}]'::jsonb, v_line, v_line,
          pg_catalog.left('Pedido do sistema anterior' || COALESCE(' (' || NULLIF(pg_catalog.btrim(v_record.data ->> 'number'), '') || ')', ''), 2000),
          1,
          CASE WHEN v_target = 'aguardando_aprovacao' THEN v_record.updated_at END,
          CASE WHEN v_target = 'aguardando_aprovacao' THEN v_actor END,
          'workspace', v_created, v_record.updated_at, v_actor, v_actor);
        INSERT INTO public.purchase_order_lines (tenant_id, company_id, order_id, line_no, product_id, description, qty, purchase_unit,
          conversion_factor, unit_price_cents, line_total_cents, created_at, updated_at, created_by, updated_by)
        VALUES (v_record.tenant_id, v_record.company_id, v_record.id, 1, v_product,
          pg_catalog.left(COALESCE(NULLIF(pg_catalog.btrim(v_record.data ->> 'productName'), ''), v_product_name), 300),
          v_qty, CASE WHEN pg_catalog.upper(COALESCE(v_product_unit, '')) ~ '^[A-Z0-9]{1,6}$' THEN pg_catalog.upper(v_product_unit) ELSE 'UN' END,
          1, v_price, v_line, v_created, v_record.updated_at, v_actor, v_actor);
        INSERT INTO public.purchase_order_events (tenant_id, company_id, order_id, kind, from_status, to_status, details, occurred_at, created_by)
        VALUES (v_record.tenant_id, v_record.company_id, v_record.id, 'criado', NULL, 'rascunho',
          pg_catalog.jsonb_build_object('origem', 'sistema_anterior', 'registroAntigo', v_record.id::text, 'migracao', '20261213001200'),
          v_created, v_actor);
        IF v_target = 'aguardando_aprovacao' THEN
          INSERT INTO public.purchase_order_events (tenant_id, company_id, order_id, kind, from_status, to_status, details, occurred_at, created_by)
          VALUES (v_record.tenant_id, v_record.company_id, v_record.id, 'enviado', 'rascunho', 'aguardando_aprovacao',
            pg_catalog.jsonb_build_object('origem', 'sistema_anterior', 'estadoAntigo', 'Enviado', 'migracao', '20261213001200'),
            v_record.updated_at, v_actor);
        END IF;
      EXCEPTION
        WHEN check_violation OR foreign_key_violation OR not_null_violation OR unique_violation OR data_exception OR insufficient_privilege OR raise_exception THEN
          v_reason := 'dados_invalidos';
      END;
    END IF;

    INSERT INTO pg_temp.f5l1_purchases VALUES (v_record.tenant_id, v_record.company_id, v_record.id,
      CASE WHEN v_reason IS NULL THEN 'migrado' ELSE 'nao_migrado' END, v_reason);
  END LOOP;
END
$f5l1_purchases$;

-- ------------------------------------------------------------------------------------------------
-- 2. Agendamentos do JSON antigo → appointments (P-E6-e), logo antes de recusar escrita no recurso.
-- ------------------------------------------------------------------------------------------------
CREATE TEMPORARY TABLE f5l1_appointments AS
SELECT backfill.legacy_tenant_id AS tenant_id, backfill.legacy_company_id AS company_id, backfill.legacy_record_id,
       backfill.appointment_id, backfill.outcome, backfill.reason
  FROM dz23_private.f5_appointments_backfill_legacy() AS backfill;

-- ------------------------------------------------------------------------------------------------
-- 3. O banco recusa gravação de purchases e calendar no JSON antigo (menos para o migrador).
-- ------------------------------------------------------------------------------------------------
CREATE FUNCTION dz23_private.f5_refuse_retired_workspace_write() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $retired$
DECLARE
  v_retired CONSTANT text[] := ARRAY['purchases', 'calendar'];
  v_resource text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF NOT (OLD.resource = ANY (v_retired)) THEN
      RETURN OLD;
    END IF;
    v_resource := OLD.resource;
  ELSIF NEW.resource = ANY (v_retired) THEN
    v_resource := NEW.resource;
  ELSIF TG_OP = 'UPDATE' AND OLD.resource = ANY (v_retired) THEN
    v_resource := OLD.resource;
  ELSE
    RETURN NEW;
  END IF;
  -- Só o migrador (manutenção, reversão e a limpeza da LGPD, que roda com o papel do dono) grava ou apaga no legado.
  IF CURRENT_USER = 'dz23_migrator' OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles AS r WHERE r.rolname = CURRENT_USER AND r.rolsuper) THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;
  -- Única exceção do app: a remoção lógica (só deleted_at) de uma linha de DEMONSTRAÇÃO (DELETE /api/demo-data).
  IF TG_OP = 'UPDATE' AND NEW.resource = OLD.resource AND NEW.data = OLD.data
     AND OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL
     AND (OLD.data -> '__demo') = 'true'::jsonb THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING
    ERRCODE = '42501',
    MESSAGE = 'WORKSPACE_RESOURCE_MOVED',
    DETAIL = 'O recurso ' || v_resource || ' não é mais gravado em workspace_records desde a F5-L1 (a leitura do sistema anterior continua).',
    HINT = CASE v_resource WHEN 'purchases' THEN 'Use /api/purchases/orders.' ELSE 'Use /api/appointments.' END;
END;
$retired$;
ALTER FUNCTION dz23_private.f5_refuse_retired_workspace_write() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_refuse_retired_workspace_write() FROM PUBLIC;

CREATE TRIGGER trg_workspace_records_f5_retired_resources BEFORE INSERT OR UPDATE OR DELETE ON public.workspace_records
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_refuse_retired_workspace_write();

-- ------------------------------------------------------------------------------------------------
-- 4. PDV: a coluna antiga em reais vira só leitura (o migrador conserva a regra de convivência).
-- ------------------------------------------------------------------------------------------------
-- Argumentos: as colunas em reais (a nova é <coluna>_cents); 'coluna=valor' = padrão (na coluna em CENTAVOS: valor × 100)
-- quando nenhuma das duas vem. Para o app: gravar a antiga (INSERT com valor; UPDATE que a muda) → recusa; a nova calcula a
-- antiga (nova / 100, exato em numeric(12,2)). Para o migrador: a regra da D1 (só a antiga → calcula a nova; as duas → batem).
CREATE FUNCTION dz23_private.f5_pos_money_columns_readonly() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $readonly$
DECLARE
  v_new jsonb := pg_catalog.to_jsonb(NEW);
  v_old jsonb;
  v_patch jsonb := '{}'::jsonb;
  v_privileged boolean := CURRENT_USER = 'dz23_migrator'
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles AS r WHERE r.rolname = CURRENT_USER AND r.rolsuper);
  v_argument text;
  v_column text;
  v_cents_column text;
  v_default numeric;
  v_reais numeric;
  v_cents numeric;
  v_reais_written boolean;
  v_cents_written boolean;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    v_old := pg_catalog.to_jsonb(OLD);
  END IF;
  FOREACH v_argument IN ARRAY TG_ARGV LOOP
    v_column := pg_catalog.split_part(v_argument, '=', 1);
    v_default := NULLIF(pg_catalog.split_part(v_argument, '=', 2), '')::numeric;
    v_cents_column := v_column || '_cents';
    v_reais := (v_new ->> v_column)::numeric;
    v_cents := (v_new ->> v_cents_column)::numeric;
    IF TG_OP = 'INSERT' THEN
      IF v_reais IS NULL AND v_cents IS NULL AND v_default IS NOT NULL THEN
        v_cents := v_default * 100;
        v_patch := v_patch || pg_catalog.jsonb_build_object(v_cents_column, v_cents::bigint);
      END IF;
      v_reais_written := v_reais IS NOT NULL;
      v_cents_written := v_cents IS NOT NULL;
    ELSE
      v_reais_written := v_reais IS DISTINCT FROM (v_old ->> v_column)::numeric;
      v_cents_written := v_cents IS DISTINCT FROM (v_old ->> v_cents_column)::numeric;
    END IF;

    IF v_reais_written AND NOT v_privileged THEN
      RAISE EXCEPTION 'POS_LEGACY_MONEY_COLUMN_READ_ONLY' USING ERRCODE = '42501', HINT = 'DZ23_POS_LEGACY_MONEY_COLUMN_READ_ONLY',
        DETAIL = pg_catalog.format('%s.%s: a coluna em reais é só leitura desde a F5-L1. Grave %s (centavos inteiros).',
                                   TG_TABLE_NAME, v_column, v_cents_column);
    END IF;
    IF v_reais_written AND v_cents_written THEN
      IF (v_reais * 100) IS DISTINCT FROM v_cents THEN
        RAISE EXCEPTION 'POS_MONEY_COLUMNS_DIVERGENT' USING ERRCODE = '23514', HINT = 'DZ23_POS_MONEY_COLUMNS_DIVERGENT',
          DETAIL = pg_catalog.format('%s.%s: %s reais e %s centavos não são o mesmo valor.', TG_TABLE_NAME, v_column,
                                     COALESCE(v_reais::text, 'vazio'), COALESCE(v_cents::text, 'vazio'));
      END IF;
    ELSIF v_reais_written THEN
      IF v_reais IS NOT NULL AND v_reais * 100 <> pg_catalog.trunc(v_reais * 100) THEN
        RAISE EXCEPTION 'POS_MONEY_FRACTION_OF_CENT' USING ERRCODE = '22003', HINT = 'DZ23_POS_MONEY_FRACTION_OF_CENT',
          DETAIL = pg_catalog.format('%s.%s: %s tem fração de centavo.', TG_TABLE_NAME, v_column, v_reais::text);
      END IF;
      v_patch := v_patch || pg_catalog.jsonb_build_object(v_cents_column, (v_reais * 100)::bigint);
    ELSIF v_cents_written THEN
      v_patch := v_patch || pg_catalog.jsonb_build_object(v_column, (v_cents / 100)::numeric(12, 2));
    END IF;
  END LOOP;
  IF v_patch <> '{}'::jsonb THEN
    NEW := pg_catalog.jsonb_populate_record(NEW, v_patch);
  END IF;
  RETURN NEW;
END;
$readonly$;
ALTER FUNCTION dz23_private.f5_pos_money_columns_readonly() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_pos_money_columns_readonly() FROM PUBLIC;

DROP TRIGGER trg_pos_cash_registers_money_sync ON public.pos_cash_registers;
DROP TRIGGER trg_pos_cash_movements_money_sync ON public.pos_cash_movements;
DROP TRIGGER trg_pos_sales_money_sync ON public.pos_sales;
DROP TRIGGER trg_pos_sale_items_money_sync ON public.pos_sale_items;
DROP TRIGGER trg_pos_sale_payments_money_sync ON public.pos_sale_payments;
DROP TRIGGER trg_pos_finance_ledger_entries_money_sync ON public.pos_finance_ledger_entries;

CREATE TRIGGER trg_pos_cash_registers_money_readonly BEFORE INSERT OR UPDATE ON public.pos_cash_registers
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_pos_money_columns_readonly('initial_amount', 'expected_amount', 'informed_amount', 'difference');
CREATE TRIGGER trg_pos_cash_movements_money_readonly BEFORE INSERT OR UPDATE ON public.pos_cash_movements
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_pos_money_columns_readonly('amount');
CREATE TRIGGER trg_pos_sales_money_readonly BEFORE INSERT OR UPDATE ON public.pos_sales
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_pos_money_columns_readonly('discount', 'subtotal', 'total');
CREATE TRIGGER trg_pos_sale_items_money_readonly BEFORE INSERT OR UPDATE ON public.pos_sale_items
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_pos_money_columns_readonly('unit_price', 'discount=0');
CREATE TRIGGER trg_pos_sale_payments_money_readonly BEFORE INSERT OR UPDATE ON public.pos_sale_payments
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_pos_money_columns_readonly('amount');
CREATE TRIGGER trg_pos_finance_ledger_entries_money_readonly BEFORE INSERT OR UPDATE ON public.pos_finance_ledger_entries
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_pos_money_columns_readonly('amount');

-- ------------------------------------------------------------------------------------------------
-- 5. PDV: terminal obrigatório no turno; o gatilho que preenchia (e criava o "Caixa 1") dá lugar ao que só confere.
-- ------------------------------------------------------------------------------------------------
ALTER TABLE public.pos_cash_registers NO FORCE ROW LEVEL SECURITY;
DO $f5l1_terminal_precheck$
DECLARE
  v_missing bigint;
BEGIN
  SELECT pg_catalog.count(*) INTO v_missing FROM public.pos_cash_registers AS register WHERE register.terminal_id IS NULL;
  IF v_missing > 0 THEN
    RAISE EXCEPTION 'DZ23_F5_CORTE_LEGADO_TURNO_SEM_TERMINAL:%', v_missing
      USING HINT = 'Há turnos sem terminal (a D1 liga todo turno ao "Caixa 1"): confira a 20261213000300 antes de cortar.';
  END IF;
END
$f5l1_terminal_precheck$;
ALTER TABLE public.pos_cash_registers FORCE ROW LEVEL SECURITY;

DROP TRIGGER trg_pos_cash_registers_terminal ON public.pos_cash_registers;
ALTER TABLE public.pos_cash_registers ALTER COLUMN terminal_id SET NOT NULL;
COMMENT ON COLUMN public.pos_cash_registers.terminal_id IS 'F5-D1/L1: o terminal do turno (ADR-0008 §2.1), obrigatório desde a F5-L1.';

-- SECURITY INVOKER: roda com o papel de quem grava o turno (dz23_app, RLS da empresa e da unidade da sessão).
CREATE FUNCTION dz23_private.f5_pos_register_terminal_check() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $terminal_check$
DECLARE
  v_terminal_unit uuid;
  v_terminal_active boolean;
BEGIN
  -- Sem terminal: quem recusa é o NOT NULL da coluna (23502), com a mensagem do banco; aqui não há o que conferir.
  IF NEW.terminal_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' OR NEW.terminal_id IS DISTINCT FROM OLD.terminal_id OR NEW.business_unit_id IS DISTINCT FROM OLD.business_unit_id THEN
    SELECT terminal.business_unit_id, terminal.active INTO v_terminal_unit, v_terminal_active
      FROM public.pos_terminals AS terminal
     WHERE terminal.tenant_id = NEW.tenant_id AND terminal.company_id = NEW.company_id AND terminal.id = NEW.terminal_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'POS_TERMINAL_NOT_FOUND' USING ERRCODE = '42501', HINT = 'DZ23_POS_TERMINAL_NOT_FOUND',
        DETAIL = 'O terminal do turno não existe nesta empresa (ou é de uma unidade fora do seu acesso).';
    END IF;
    IF NOT v_terminal_active THEN
      RAISE EXCEPTION 'POS_TERMINAL_INACTIVE' USING ERRCODE = '23514', HINT = 'DZ23_POS_TERMINAL_INACTIVE',
        DETAIL = 'O terminal está desativado. Peça a quem configura o PDV para reativá-lo ou abra o turno em outro terminal.';
    END IF;
    IF v_terminal_unit IS DISTINCT FROM NEW.business_unit_id THEN
      RAISE EXCEPTION 'POS_TERMINAL_BUSINESS_UNIT_MISMATCH' USING ERRCODE = '23514', HINT = 'DZ23_POS_TERMINAL_BUSINESS_UNIT_MISMATCH',
        DETAIL = 'O turno precisa ser da mesma unidade de negócio do terminal.';
    END IF;
  END IF;
  RETURN NEW;
END;
$terminal_check$;
ALTER FUNCTION dz23_private.f5_pos_register_terminal_check() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_pos_register_terminal_check() FROM PUBLIC;

CREATE TRIGGER trg_pos_cash_registers_terminal_check BEFORE INSERT OR UPDATE OF terminal_id, business_unit_id ON public.pos_cash_registers
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_pos_register_terminal_check();

-- ------------------------------------------------------------------------------------------------
-- 6. Estoque: movimento novo só com depósito; saldo zero ⇒ valor zero no CHECK (validado).
-- ------------------------------------------------------------------------------------------------
CREATE FUNCTION dz23_private.f5_inventory_movement_requires_location() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $requires_location$
BEGIN
  -- Lido pelo JSON da linha: com a coluna ausente (reversão manual da B1 numa transação de manutenção), não há o que conferir.
  IF (pg_catalog.to_jsonb(NEW) ? 'location_id') AND (pg_catalog.to_jsonb(NEW) ->> 'location_id') IS NULL
     AND CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles AS r WHERE r.rolname = CURRENT_USER AND r.rolsuper) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'INVENTORY_LOCATION_REQUIRED', HINT = 'DZ23_INVENTORY_LOCATION_REQUIRED',
      DETAIL = 'Desde a F5-L1 todo movimento de estoque tem depósito (razão v2, /api/inventory/v2/movements).';
  END IF;
  RETURN NEW;
END;
$requires_location$;
ALTER FUNCTION dz23_private.f5_inventory_movement_requires_location() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_inventory_movement_requires_location() FROM PUBLIC;

CREATE TRIGGER trg_inventory_stock_movements_location_required BEFORE INSERT ON public.inventory_stock_movements
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_inventory_movement_requires_location();

DO $f5l1_value_precheck$
DECLARE
  v_bad bigint;
BEGIN
  -- O migrador lê todos os saldos (política inventory_item_stock_migrator).
  SELECT pg_catalog.count(*) INTO v_bad FROM public.inventory_item_stock AS stock WHERE NOT (stock.stock > 0 OR stock.stock_value_cents = 0);
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'DZ23_F5_CORTE_LEGADO_SALDO_ZERO_COM_VALOR:%', v_bad
      USING HINT = 'Há saldo zero com valor de estoque: confira a conferência do estoque (§2.12) e ajuste pelo razão antes de cortar.';
  END IF;
END
$f5l1_value_precheck$;
ALTER TABLE public.inventory_item_stock
  ADD CONSTRAINT inventory_item_stock_zero_value_check CHECK ((stock > (0)::numeric) OR (stock_value_cents = 0)) NOT VALID;
ALTER TABLE public.inventory_item_stock VALIDATE CONSTRAINT inventory_item_stock_zero_value_check;

-- ------------------------------------------------------------------------------------------------
-- 7. Relatório por empresa: pedidos e agendamentos migrados e não migrados (com o motivo).
-- ------------------------------------------------------------------------------------------------
INSERT INTO public.legacy_migration_reports AS report (tenant_id, company_id, migration, counts, not_migrated, not_migrated_count, warnings, created_by, updated_by)
SELECT company.tenant_id, company.company_id, '20261213001200',
       pg_catalog.jsonb_build_object(
         'pedidosMigrados', (SELECT pg_catalog.count(*) FROM pg_temp.f5l1_purchases AS p
                              WHERE p.tenant_id = company.tenant_id AND p.company_id = company.company_id AND p.outcome = 'migrado'),
         'pedidosJaMigrados', (SELECT pg_catalog.count(*) FROM pg_temp.f5l1_purchases AS p
                                WHERE p.tenant_id = company.tenant_id AND p.company_id = company.company_id AND p.outcome = 'ja_migrado'),
         'pedidosNaoMigrados', (SELECT pg_catalog.count(*) FROM pg_temp.f5l1_purchases AS p
                                 WHERE p.tenant_id = company.tenant_id AND p.company_id = company.company_id AND p.outcome = 'nao_migrado'),
         'pedidosFechadosSoLeitura', (SELECT pg_catalog.count(*) FROM pg_temp.f5l1_purchases AS p
                                       WHERE p.tenant_id = company.tenant_id AND p.company_id = company.company_id AND p.outcome = 'fechado_so_leitura'),
         'agendamentosMigrados', (SELECT pg_catalog.count(*) FROM pg_temp.f5l1_appointments AS a
                                   WHERE a.tenant_id = company.tenant_id AND a.company_id = company.company_id AND a.outcome = 'convertido'),
         'agendamentosJaMigrados', (SELECT pg_catalog.count(*) FROM pg_temp.f5l1_appointments AS a
                                     WHERE a.tenant_id = company.tenant_id AND a.company_id = company.company_id AND a.outcome = 'ja_convertido'),
         'agendamentosNaoMigrados', (SELECT pg_catalog.count(*) FROM pg_temp.f5l1_appointments AS a
                                      WHERE a.tenant_id = company.tenant_id AND a.company_id = company.company_id AND a.outcome = 'nao_convertido')),
       COALESCE((SELECT pg_catalog.jsonb_agg(item.entry ORDER BY item.kind, item.id)
                   FROM (SELECT 'pedido_de_compra' AS kind, p.legacy_record_id AS id,
                                pg_catalog.jsonb_build_object('tipo', 'pedido_de_compra', 'registroAntigo', p.legacy_record_id, 'motivo', p.reason) AS entry
                           FROM pg_temp.f5l1_purchases AS p
                          WHERE p.tenant_id = company.tenant_id AND p.company_id = company.company_id AND p.outcome = 'nao_migrado'
                         UNION ALL
                         SELECT 'agendamento', a.legacy_record_id,
                                pg_catalog.jsonb_build_object('tipo', 'agendamento', 'registroAntigo', a.legacy_record_id, 'motivo', a.reason)
                           FROM pg_temp.f5l1_appointments AS a
                          WHERE a.tenant_id = company.tenant_id AND a.company_id = company.company_id AND a.outcome = 'nao_convertido') AS item),
                '[]'::jsonb),
       (SELECT pg_catalog.count(*)::integer FROM pg_temp.f5l1_purchases AS p
         WHERE p.tenant_id = company.tenant_id AND p.company_id = company.company_id AND p.outcome = 'nao_migrado')
       + (SELECT pg_catalog.count(*)::integer FROM pg_temp.f5l1_appointments AS a
           WHERE a.tenant_id = company.tenant_id AND a.company_id = company.company_id AND a.outcome = 'nao_convertido'),
       '[]'::jsonb,
       'system:migracao-f5-l1', 'system:migracao-f5-l1'
  FROM (SELECT p.tenant_id, p.company_id FROM pg_temp.f5l1_purchases AS p
        UNION
        SELECT a.tenant_id, a.company_id FROM pg_temp.f5l1_appointments AS a) AS company
 ORDER BY company.tenant_id, company.company_id
ON CONFLICT (tenant_id, company_id, migration) DO UPDATE
  SET counts = EXCLUDED.counts, not_migrated = EXCLUDED.not_migrated, not_migrated_count = EXCLUDED.not_migrated_count,
      warnings = EXCLUDED.warnings, updated_at = pg_catalog.now(), updated_by = EXCLUDED.updated_by;
DROP TABLE pg_temp.f5l1_purchases;
DROP TABLE pg_temp.f5l1_appointments;

-- ------------------------------------------------------------------------------------------------
-- 8. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar.
-- ------------------------------------------------------------------------------------------------
DO $f5l1_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_table text;
  v_trigger text[];
  v_function pg_catalog.regprocedure;
  v_name text;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['workspace_records', 'pos_cash_registers', 'pos_cash_movements', 'pos_sales', 'pos_sale_items',
    'pos_sale_payments', 'pos_finance_ledger_entries', 'inventory_stock_movements', 'inventory_item_stock', 'purchase_orders',
    'purchase_order_lines', 'purchase_order_events', 'appointments'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c
                    WHERE c.oid = pg_catalog.to_regclass('public.' || v_table) AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F5_CORTE_LEGADO_RLS_MISSING:%', v_table;
    END IF;
  END LOOP;

  FOREACH v_trigger SLICE 1 IN ARRAY ARRAY[
    ARRAY['workspace_records', 'trg_workspace_records_f5_retired_resources'],
    ARRAY['pos_cash_registers', 'trg_pos_cash_registers_money_readonly'], ARRAY['pos_cash_movements', 'trg_pos_cash_movements_money_readonly'],
    ARRAY['pos_sales', 'trg_pos_sales_money_readonly'], ARRAY['pos_sale_items', 'trg_pos_sale_items_money_readonly'],
    ARRAY['pos_sale_payments', 'trg_pos_sale_payments_money_readonly'],
    ARRAY['pos_finance_ledger_entries', 'trg_pos_finance_ledger_entries_money_readonly'],
    ARRAY['pos_cash_registers', 'trg_pos_cash_registers_terminal_check'],
    ARRAY['inventory_stock_movements', 'trg_inventory_stock_movements_location_required']] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t
                    WHERE t.tgrelid = pg_catalog.to_regclass('public.' || v_trigger[1]) AND t.tgname = v_trigger[2]
                      AND NOT t.tgisinternal AND t.tgenabled <> 'D') THEN
      RAISE EXCEPTION 'DZ23_F5_CORTE_LEGADO_TRIGGER_MISSING:%', v_trigger[2];
    END IF;
  END LOOP;
  -- Os gatilhos da convivência (D1) e do preenchimento do terminal saíram.
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t
              WHERE NOT t.tgisinternal AND (t.tgname LIKE 'trg\_pos\_%\_money\_sync' OR t.tgname = 'trg_pos_cash_registers_terminal')) THEN
    RAISE EXCEPTION 'DZ23_F5_CORTE_LEGADO_OLD_TRIGGER_LEFT';
  END IF;

  FOREACH v_function IN ARRAY ARRAY[
    'dz23_private.f5_refuse_retired_workspace_write()', 'dz23_private.f5_pos_money_columns_readonly()',
    'dz23_private.f5_pos_register_terminal_check()', 'dz23_private.f5_inventory_movement_requires_location()'
  ]::pg_catalog.regprocedure[] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function AND p.proowner = v_migrator AND NOT p.prosecdef
         AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
      RAISE EXCEPTION 'DZ23_F5_CORTE_LEGADO_FUNCTION_UNSAFE:%', v_function;
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function
         AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee <> p.proowner))) THEN
      RAISE EXCEPTION 'DZ23_F5_CORTE_LEGADO_FUNCTION_UNSAFE:acl:%', v_function;
    END IF;
  END LOOP;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute AS a
                  WHERE a.attrelid = 'public.pos_cash_registers'::pg_catalog.regclass AND a.attname = 'terminal_id' AND a.attnotnull) THEN
    RAISE EXCEPTION 'DZ23_F5_CORTE_LEGADO_TERMINAL_NULLABLE';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint AS c
                  WHERE c.conrelid = 'public.inventory_item_stock'::pg_catalog.regclass AND c.conname = 'inventory_item_stock_zero_value_check'
                    AND c.convalidated) THEN
    RAISE EXCEPTION 'DZ23_F5_CORTE_LEGADO_ZERO_VALUE_CHECK_NOT_VALIDATED';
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
    RAISE EXCEPTION 'DZ23_F5_CORTE_LEGADO_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f5l1_check$;

SET LOCAL search_path TO DEFAULT;
