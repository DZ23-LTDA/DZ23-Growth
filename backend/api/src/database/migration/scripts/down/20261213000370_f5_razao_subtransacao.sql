-- Desfaz a 20261213000370_f5_razao_subtransacao.sql (F5-B2). NÃO é aplicado pelo motor; rode à mão, numa transação, como
-- dz23_migrator, ANTES do down da 20261213000200 (razão de estoque v2):
--   BEGIN; \i down/20261213000370_f5_razao_subtransacao.sql  COMMIT;
-- Depois apague a linha 20261213000370_f5_razao_subtransacao.sql de schema_migrations.
--
-- Volta os dois gatilhos adiados do razão ao corpo da 20261213000200 (conferência pelo xmin: movimento gravado em
-- SAVEPOINT volta a ser recusado no commit; o do depósito × lote deixa de conferir a variação e volta a só exigir um
-- movimento), tira o gatilho que carimba a transação de topo e a coluna ledger_xact_id.
-- Nenhum dado de negócio se perde (a coluna só serve à conferência da transação em curso).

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
DO $f5b2_down$
BEGIN
  -- Junção F5 onda 2 (mesma regra do FIX-F5-O1 nos downs das ondas 0 e 1): fora de transação explícita uma falha no meio
  -- deixaria o banco pela metade; recusa ANTES de mudar qualquer coisa.
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_RAZAO_SUBTRANSACAO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode a reversão como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f5_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F5_RAZAO_SUBTRANSACAO_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261213000370_f5_razao_subtransacao.sql  depois  COMMIT;';
  END IF;

-- Saldo do depósito × lote: corpo da 20261213000200.
CREATE OR REPLACE FUNCTION dz23_private.enforce_inventory_location_balance_ledger() RETURNS trigger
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
REVOKE ALL ON FUNCTION dz23_private.enforce_inventory_location_balance_ledger() FROM PUBLIC;

-- Saldo da empresa: corpo da 20261213000200.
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

DROP TRIGGER trg_inventory_stock_movements_ledger_xact ON public.inventory_stock_movements;
DROP FUNCTION dz23_private.inventory_movement_stamp_xact();
-- O razão é só-inserção, mas ALTER TABLE não passa pelos gatilhos de linha: a coluna sai sem tocar nas linhas.
ALTER TABLE public.inventory_stock_movements DROP COLUMN ledger_xact_id;

BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_attribute AS attribute
              WHERE attribute.attrelid = 'public.inventory_stock_movements'::pg_catalog.regclass AND attribute.attname = 'ledger_xact_id' AND NOT attribute.attisdropped)
     OR pg_catalog.to_regprocedure('dz23_private.inventory_movement_stamp_xact()') IS NOT NULL
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p WHERE p.oid = 'dz23_private.enforce_inventory_item_stock_ledger()'::pg_catalog.regprocedure
                     AND pg_catalog.strpos(p.prosrc, 'm.xmin = pg_catalog.pg_current_xact_id()::text::xid') > 0)
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p WHERE p.oid = 'dz23_private.enforce_inventory_location_balance_ledger()'::pg_catalog.regprocedure
                     AND pg_catalog.strpos(p.prosrc, 'movement.xmin = pg_catalog.pg_current_xact_id()::text::xid') > 0) THEN
    RAISE EXCEPTION 'DZ23_F5_RAZAO_SUBTRANSACAO_DOWN';
  END IF;
END;
END
$f5b2_down$;

SET LOCAL search_path TO DEFAULT;
