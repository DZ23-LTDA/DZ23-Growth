-- Desfaz a 20261213000200_f5_razao_de_estoque_v2.sql (F5-B1). NÃO é aplicado pelo motor (o motor só lê os .sql da pasta
-- scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261213000200_f5_razao_de_estoque_v2.sql  COMMIT;
-- Depois apague a linha 20261213000200_f5_razao_de_estoque_v2.sql de schema_migrations e volte o código
-- (inventory/locations, plugins/inventory-locations.ts e o fragmento f5-depositos).
--
-- RECUSA (DZ23_F5_RAZAO_DOWN_HAS_ROWS) enquanto houver dado de uso do razão v2: movimento do caminho novo que não seja a
-- abertura da migração, lote, reserva, bloqueio, depósito criado por gente, saldo com reservado/bloqueado, configuração
-- alterada, produto com controle de lote ou máximo de estoque preenchido. Sem chave para liberar: são dados da empresa.
-- RECUSA também (FIX-F5-O1): fora de transação explícita (DZ23_F5_RAZAO_DOWN_NOT_IN_TRANSACTION) e com depósito da
-- abertura editado por uma pessoa (DZ23_F5_RAZAO_DOWN_DEPOSITO_EDITADO, com a contagem).
--
-- Sem dado de uso, desfaz a abertura: os saldos das unidades reabertos em zero voltam somando o que foi zerado (o
-- caminho antigo pode ter mexido depois; a soma preserva), os movimentos da abertura e da reabertura saem (só-inserção
-- desligado só nesta transação) e o relatório da migração sai. Volta o gatilho adiado da F2 (só quantidade), os 5 tipos,
-- os privilégios da F2 no razão (o dz23_app volta a ter UPDATE e DELETE, baseline :6645) e tira as tabelas, colunas e
-- funções novas.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- FIX-F5-O2: marca a transação (sem relógio). A guarda do DO a seguir confere que continua NA MESMA transação: o psql sem
-- BEGIN (cada comando na sua transação) perde a marca e recusa antes de mudar qualquer coisa; o arquivo numa transação
-- explícita, ou inteiro numa mensagem só (com ou sem BEGIN/COMMIT nela), passa.
-- FIX-F5-O3 (M2): a guarda e TODAS as mudanças estão no MESMO bloco DO (as instruções seguem como estão, dentro do
-- PL/pgSQL; os DO de antes viraram blocos aninhados). Se a guarda recusa, nada mais roda — em transação explícita, com
-- `psql -f` sem ON_ERROR_STOP ou comando a comando em autocommit. A guarda confere o papel ANTES da transação (quem não é
-- migrador recebe a mensagem do papel).
SELECT pg_catalog.set_config('dz23.f5_down_xid', pg_catalog.txid_current()::text, true);
DO $f5b1_down$
BEGIN
  -- FIX-F5-O1: fora de transação explícita cada comando se confirmaria sozinho e um erro no meio deixaria o FORCE RLS do
  -- razão desligado e o só-inserção desligado; recusa ANTES de mudar qualquer coisa.
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_RAZAO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f5_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F5_RAZAO_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261213000200_f5_razao_de_estoque_v2.sql  depois  COMMIT;';
  END IF;

-- O razão e o saldo da unidade não têm política para o migrador: sem FORCE (o migrador é o dono) ele vê todas as linhas.
-- As outras tabelas têm a política *_migrator (USING true).
LOCK TABLE public.inventory_item_stock, public.inventory_stock_balances, public.inventory_stock_movements IN ACCESS EXCLUSIVE MODE;
ALTER TABLE public.inventory_stock_movements NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_stock_balances NO FORCE ROW LEVEL SECURITY;

DECLARE
  v_edited bigint;
BEGIN
  -- FIX-F5-O1: depósito da abertura (padrão de venda) que uma pessoa editou (nome, estabelecimento, ativo…): o down o
  -- apagaria em silêncio. Recusa clara, com a contagem.
  SELECT pg_catalog.count(*) INTO v_edited
    FROM public.inventory_locations AS location
   WHERE location.created_by = 'system:migracao-f5-b1'
     AND location.updated_by IS DISTINCT FROM 'system:migracao-f5-b1';
  IF v_edited > 0 THEN
    RAISE EXCEPTION 'DZ23_F5_RAZAO_DOWN_DEPOSITO_EDITADO:%', v_edited
      USING HINT = 'Há depósito criado pela abertura e depois editado por uma pessoa; o down o apagaria sem aviso. Exporte e trate esses depósitos antes de desfazer a migração.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.inventory_stock_movements AS movement
              WHERE movement.location_id IS NOT NULL
                AND (movement.movement_type <> 'opening_balance' OR movement.created_by IS DISTINCT FROM 'system:migracao-f5-b1'))
     OR EXISTS (SELECT 1 FROM public.inventory_lots)
     OR EXISTS (SELECT 1 FROM public.inventory_reservations)
     OR EXISTS (SELECT 1 FROM public.inventory_blocks)
     OR EXISTS (SELECT 1 FROM public.inventory_locations AS location WHERE location.created_by IS DISTINCT FROM 'system:migracao-f5-b1')
     OR EXISTS (SELECT 1 FROM public.inventory_location_balances AS balance WHERE balance.reserved > 0 OR balance.blocked > 0)
     OR EXISTS (SELECT 1 FROM public.inventory_settings AS settings
                 WHERE settings.created_by IS DISTINCT FROM 'system:migracao-f5-b1' OR settings.updated_by IS DISTINCT FROM 'system:migracao-f5-b1'
                    OR settings.reserve_on_sales_order OR settings.expiry_alert_days <> 30)
     OR EXISTS (SELECT 1 FROM public.catalog_items AS item WHERE item.tracks_lots OR item.tracks_expiry)
     OR EXISTS (SELECT 1 FROM public.inventory_item_stock AS stock WHERE stock.max_stock IS NOT NULL) THEN
    RAISE EXCEPTION 'DZ23_F5_RAZAO_DOWN_HAS_ROWS'
      USING HINT = 'Há movimento do razão v2, lote, reserva, bloqueio, depósito cadastrado, configuração ou controle de lote/máximo em uso. Não desfaça esta migração.';
  END IF;
END;

-- 1. Abertura desfeita: unidades reabertas voltam (somando o que foi zerado); movimentos da abertura e relatório saem.
UPDATE public.inventory_stock_balances AS unit_row
   SET stock = unit_row.stock + (movement.previous_unit_stock - movement.resulting_unit_stock), updated_at = pg_catalog.now()
  FROM public.inventory_stock_movements AS movement
 WHERE movement.effect_key LIKE 'f5-b1-reabertura-unidade:%' AND movement.created_by = 'system:migracao-f5-b1'
   AND unit_row.tenant_id = movement.tenant_id AND unit_row.company_id = movement.company_id
   AND unit_row.business_unit_id = movement.business_unit_id AND unit_row.product_id = movement.product_id;
ALTER TABLE public.inventory_stock_movements DISABLE TRIGGER trg_inventory_stock_movements_append_only;
DELETE FROM public.inventory_stock_movements AS movement
 WHERE movement.created_by = 'system:migracao-f5-b1'
   AND (movement.movement_type = 'opening_balance' OR movement.effect_key LIKE 'f5-b1-reabertura-unidade:%');
ALTER TABLE public.inventory_stock_movements ENABLE TRIGGER trg_inventory_stock_movements_append_only;
DELETE FROM public.legacy_migration_reports WHERE migration = '20261213000200_f5_razao_de_estoque_v2';

-- 2. Gatilho adiado do saldo da empresa: o da F2 (só quantidade), com o corpo da 20261202002600.
DROP TRIGGER trg_inventory_item_stock_ledger ON public.inventory_item_stock;
CREATE OR REPLACE FUNCTION dz23_private.enforce_inventory_item_stock_ledger() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  v_previous numeric(15,3);
BEGIN
  v_previous := CASE WHEN TG_OP = 'INSERT' THEN 0 ELSE OLD.stock END;
  IF v_previous = NEW.stock THEN
    RETURN NEW;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.inventory_stock_movements m
     WHERE m.tenant_id = NEW.tenant_id AND m.company_id = NEW.company_id AND m.product_id = NEW.product_id
       AND m.previous_stock = v_previous AND m.resulting_stock = NEW.stock
       AND m.xmin = pg_catalog.pg_current_xact_id()::text::xid
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'PRODUCT_STOCK_LEDGER_REQUIRED';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION dz23_private.enforce_inventory_item_stock_ledger() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER trg_inventory_item_stock_ledger AFTER INSERT OR UPDATE OF stock ON public.inventory_item_stock
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION dz23_private.enforce_inventory_item_stock_ledger();

-- 3. O razão: gatilhos, vínculos, índices, CHECKs e colunas novas saem; os 5 tipos voltam.
DROP TRIGGER trg_inventory_stock_movements_location_guard ON public.inventory_stock_movements;
DROP TRIGGER trg_inventory_stock_movements_append_only ON public.inventory_stock_movements;
DROP TRIGGER trg_inventory_stock_movements_no_truncate ON public.inventory_stock_movements;
DROP FUNCTION dz23_private.inventory_movement_location_guard();
DROP INDEX public.uq_inventory_stock_movements_effect_key_v2;
DROP INDEX public.idx_inventory_stock_movements_returned;
DROP INDEX public.idx_inventory_stock_movements_location;
DROP INDEX public.idx_inventory_stock_movements_origin;
ALTER TABLE public.inventory_stock_movements
  DROP CONSTRAINT inventory_stock_movements_reverses_fkey,
  DROP CONSTRAINT inventory_stock_movements_returned_fkey,
  DROP CONSTRAINT inventory_stock_movements_location_fkey,
  DROP CONSTRAINT inventory_stock_movements_lot_fkey,
  DROP CONSTRAINT inventory_stock_movements_reverses_key,
  DROP CONSTRAINT inventory_stock_movements_scope_product_key,
  DROP CONSTRAINT inventory_stock_movements_value_check,
  DROP CONSTRAINT inventory_stock_movements_company_value_check,
  DROP CONSTRAINT inventory_stock_movements_origin_check,
  DROP CONSTRAINT inventory_stock_movements_fingerprint_check,
  DROP CONSTRAINT inventory_stock_movements_reversal_kind_check,
  DROP CONSTRAINT inventory_stock_movements_reversal_self_check,
  DROP CONSTRAINT inventory_stock_movements_legacy_shape_check,
  DROP CONSTRAINT inventory_stock_movements_new_path_required_check,
  DROP CONSTRAINT inventory_stock_movements_new_path_chain_check,
  DROP CONSTRAINT inventory_stock_movements_new_path_direction_check,
  DROP CONSTRAINT inventory_stock_movements_new_path_value_sign_check,
  DROP CONSTRAINT inventory_stock_movements_movement_type_check;
ALTER TABLE public.inventory_stock_movements
  ADD CONSTRAINT inventory_stock_movements_movement_type_check CHECK ((movement_type = ANY (ARRAY['entry'::text, 'output'::text, 'adjustment'::text, 'pos_sale'::text, 'pos_reversal'::text])));
ALTER TABLE public.inventory_stock_movements
  DROP COLUMN location_id,
  DROP COLUMN lot_id,
  DROP COLUMN value_cents,
  DROP COLUMN previous_value_cents,
  DROP COLUMN resulting_value_cents,
  DROP COLUMN origin_kind,
  DROP COLUMN origin_id,
  DROP COLUMN origin_line_id,
  DROP COLUMN reverses_movement_id,
  DROP COLUMN returned_movement_id,
  DROP COLUMN fingerprint;

-- Privilégios da F2 no razão (baseline :6645).
REVOKE ALL ON TABLE public.inventory_stock_movements FROM dz23_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.inventory_stock_movements TO dz23_app;

-- 4. Tabelas novas (na ordem das FKs) e as funções delas.
DROP TABLE public.inventory_blocks;
DROP TABLE public.inventory_reservations;
DROP TABLE public.inventory_location_balances;
DROP TABLE public.inventory_lots;
DROP TABLE public.inventory_settings;
DROP TABLE public.inventory_locations;
DROP FUNCTION dz23_private.enforce_inventory_location_balance_ledger();
DROP FUNCTION dz23_private.inventory_block_release_guard();
DROP FUNCTION dz23_private.inventory_reservation_guard();
DROP FUNCTION dz23_private.inventory_balance_guard();
DROP FUNCTION dz23_private.inventory_lot_guard();
DROP FUNCTION dz23_private.inventory_location_guard();
DROP FUNCTION dz23_private.inventory_settings_guard();
DROP FUNCTION dz23_private.inventory_reject_mutation();
DROP FUNCTION dz23_private.allocate_cents_largest_remainder(bigint, bigint[]);
DROP FUNCTION dz23_private.round_half_even_cents(numeric);

-- 5. Colunas novas do saldo da empresa e do catálogo.
ALTER TABLE public.inventory_item_stock
  DROP CONSTRAINT inventory_item_stock_value_check,
  DROP CONSTRAINT inventory_item_stock_max_stock_check,
  DROP COLUMN stock_value_cents,
  DROP COLUMN cost_unknown,
  DROP COLUMN max_stock;
ALTER TABLE public.catalog_items
  DROP CONSTRAINT catalog_items_tracks_expiry_check,
  DROP COLUMN tracks_lots,
  DROP COLUMN tracks_expiry;

ALTER TABLE public.inventory_stock_movements FORCE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_stock_balances FORCE ROW LEVEL SECURITY;

-- Conferência: o estado da F2 (gatilho só de quantidade, 5 tipos, UPDATE/DELETE do app no razão, sem tabelas novas).
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS trigger_row
                  WHERE trigger_row.tgrelid = 'public.inventory_item_stock'::pg_catalog.regclass AND trigger_row.tgname = 'trg_inventory_item_stock_ledger'
                    AND trigger_row.tgenabled = 'O' AND trigger_row.tgdeferrable AND trigger_row.tginitdeferred) THEN
    RAISE EXCEPTION 'DZ23_F5_RAZAO_DOWN_TRIGGER';
  END IF;
  IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.inventory_stock_movements', 'UPDATE')
     OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.inventory_stock_movements', 'DELETE') THEN
    RAISE EXCEPTION 'DZ23_F5_RAZAO_DOWN_PRIVILEGE';
  END IF;
  IF pg_catalog.to_regclass('public.inventory_locations') IS NOT NULL OR pg_catalog.to_regclass('public.inventory_location_balances') IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F5_RAZAO_DOWN_TABLES';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS class_row
                  WHERE class_row.oid = 'public.inventory_stock_movements'::pg_catalog.regclass AND class_row.relrowsecurity AND class_row.relforcerowsecurity) THEN
    RAISE EXCEPTION 'DZ23_F5_RAZAO_DOWN_RLS';
  END IF;
END;
END
$f5b1_down$;

SET LOCAL search_path TO DEFAULT;
