-- F5-B2: o razão de estoque aceita movimento gravado dentro de PONTO DE SALVAMENTO (SAVEPOINT) — risco registrado pela
-- F5-B1. Migração para a frente (expand); roda na transação do motor, como dz23_migrator.
--
-- Problema. Os dois gatilhos adiados do razão — o do saldo da empresa (dz23_private.enforce_inventory_item_stock_ledger,
-- F2, estendido ao valor pela B1) e o do saldo por depósito × lote (dz23_private.enforce_inventory_location_balance_ledger,
-- B1) — exigem no commit um movimento "da mesma transação" conferindo `movement.xmin = pg_current_xact_id()`. Movimento
-- gravado dentro de um SAVEPOINT (Drizzle `tx.transaction(...)` aninhado, usado pela D6, pela E3 e pela conferência por
-- título) recebe no xmin o id da SUBTRANSAÇÃO; pg_current_xact_id() devolve o id da transação de TOPO. O saldo mudado no
-- savepoint liberado seria recusado no commit (PRODUCT_STOCK_LEDGER_REQUIRED / INVENTORY_LOCATION_BALANCE_LEDGER_REQUIRED).
--
-- Raiz. O movimento passa a carregar o id da transação de TOPO numa coluna própria, `ledger_xact_id xid8`, preenchida
-- SEMPRE pelo banco num gatilho BEFORE INSERT (pg_current_xact_id() devolve o id de topo também dentro de subtransação; o
-- valor enviado pela aplicação é ignorado e sobrescrito, então ninguém "adianta" um movimento para outra transação). Os
-- dois gatilhos adiados passam a comparar `ledger_xact_id = pg_current_xact_id()` em vez do xmin. Savepoint DESFEITO não
-- deixa rastro: a linha do movimento desfeito é invisível (abortada) e o saldo dele também volta.
--
--   1. inventory_stock_movements.ledger_xact_id xid8 (nulo nas linhas antigas: o gatilho adiado só olha a transação atual).
--   2. dz23_private.inventory_movement_stamp_xact() + gatilho trg_inventory_stock_movements_ledger_xact (BEFORE INSERT).
--   3. Os dois gatilhos adiados: o corpo da 20261213000200 (B1) trocando a conferência do xmin pela coluna; o do depósito
--      × lote passa também a exigir movimento com quantidade IGUAL à variação do em mãos (auditoria das ondas 0+1).
--
-- Coluna nova sem valor padrão (não reescreve a tabela); nenhum índice novo (os gatilhos filtram por empresa e produto, já
-- indexados). Reversão manual: scripts/down/20261213000370_f5_razao_subtransacao.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f5b2_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_RAZAO_SUBTRANSACAO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regprocedure('dz23_private.enforce_inventory_item_stock_ledger()') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.enforce_inventory_location_balance_ledger()') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute AS attribute
                     WHERE attribute.attrelid = pg_catalog.to_regclass('public.inventory_stock_movements')
                       AND attribute.attname = 'fingerprint' AND NOT attribute.attisdropped) THEN
    RAISE EXCEPTION 'DZ23_F5_RAZAO_SUBTRANSACAO_DEPENDENCY_MISSING:%', 'razão de estoque v2 da F5-B1'
      USING HINT = 'A migração 20261213000200_f5_razao_de_estoque_v2.sql precisa estar aplicada.';
  END IF;
END
$f5b2_role$;

-- 1. Id da transação de topo do movimento.
ALTER TABLE public.inventory_stock_movements ADD COLUMN ledger_xact_id xid8;
COMMENT ON COLUMN public.inventory_stock_movements.ledger_xact_id IS 'F5-B2: id da transação de TOPO que gravou o movimento (pg_current_xact_id(), também dentro de SAVEPOINT). Preenchido só pelo gatilho trg_inventory_stock_movements_ledger_xact; os gatilhos adiados do razão conferem por ele (antes: xmin, que dentro de savepoint é o da subtransação).';

-- 2. O banco carimba a transação de topo em todo movimento novo (o valor enviado é ignorado).
CREATE FUNCTION dz23_private.inventory_movement_stamp_xact() RETURNS trigger
    LANGUAGE plpgsql SECURITY INVOKER
    SET search_path TO 'pg_catalog'
    AS $stamp$
BEGIN
  NEW.ledger_xact_id := pg_catalog.pg_current_xact_id();
  RETURN NEW;
END;
$stamp$;
ALTER FUNCTION dz23_private.inventory_movement_stamp_xact() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.inventory_movement_stamp_xact() FROM PUBLIC;
CREATE TRIGGER trg_inventory_stock_movements_ledger_xact BEFORE INSERT ON public.inventory_stock_movements
  FOR EACH ROW EXECUTE FUNCTION dz23_private.inventory_movement_stamp_xact();

-- 3a. Saldo da empresa (corpo da 20261213000200; só a conferência da transação muda).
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
  -- F5-B2: "da transação" = mesma transação de TOPO (ledger_xact_id), inclusive movimento gravado em SAVEPOINT liberado.
  IF EXISTS (
    SELECT 1 FROM public.inventory_stock_movements m
     WHERE m.tenant_id = NEW.tenant_id AND m.company_id = NEW.company_id AND m.product_id = NEW.product_id
       AND m.location_id IS NOT NULL
       AND m.previous_stock = v_previous AND m.resulting_stock = NEW.stock
       AND m.previous_value_cents = v_previous_value AND m.resulting_value_cents = NEW.stock_value_cents
       AND m.ledger_xact_id = pg_catalog.pg_current_xact_id()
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
       AND m.ledger_xact_id = pg_catalog.pg_current_xact_id()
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

-- 3b. Saldo do depósito × lote: além da transação de topo (savepoint), o gatilho passa a conferir a VARIAÇÃO (auditoria das
-- ondas 0+1): cada mudança de em mãos precisa de um movimento da transação, no mesmo depósito, produto e lote, com a
-- quantidade IGUAL à variação (o razão grava um UPDATE do saldo por movimento). Antes bastava existir um movimento: +5 no
-- razão com +7 no saldo passava.
CREATE OR REPLACE FUNCTION dz23_private.enforce_inventory_location_balance_ledger() RETURNS trigger
    LANGUAGE plpgsql SECURITY INVOKER
    SET search_path TO 'pg_catalog'
    AS $balance_ledger$
DECLARE
  v_previous numeric(15,3);
  v_delta numeric(15,3);
BEGIN
  v_previous := CASE WHEN TG_OP = 'INSERT' THEN 0 ELSE OLD.on_hand END;
  IF v_previous = NEW.on_hand THEN
    RETURN NEW;
  END IF;
  v_delta := NEW.on_hand - v_previous;
  IF NOT EXISTS (
    SELECT 1 FROM public.inventory_stock_movements AS movement
     WHERE movement.tenant_id = NEW.tenant_id AND movement.company_id = NEW.company_id
       AND movement.location_id = NEW.location_id AND movement.product_id = NEW.product_id
       AND movement.lot_id IS NOT DISTINCT FROM NEW.lot_id
       AND movement.quantity = v_delta
       AND movement.ledger_xact_id = pg_catalog.pg_current_xact_id()
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'INVENTORY_LOCATION_BALANCE_LEDGER_REQUIRED', HINT = 'DZ23_INVENTORY_LOCATION_BALANCE_LEDGER_REQUIRED',
      DETAIL = 'O saldo do depósito × lote só muda pelo razão: precisa de um movimento da mesma transação com a mesma quantidade da variação.';
  END IF;
  RETURN NEW;
END;
$balance_ledger$;
REVOKE ALL ON FUNCTION dz23_private.enforce_inventory_location_balance_ledger() FROM PUBLIC;

-- Conferência final (falha fechada) -------------------------------------------------------------------------------------
DO $f5b2_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_function text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute AS attribute
                  WHERE attribute.attrelid = 'public.inventory_stock_movements'::pg_catalog.regclass AND attribute.attname = 'ledger_xact_id'
                    AND attribute.atttypid = 'pg_catalog.xid8'::pg_catalog.regtype AND NOT attribute.attisdropped AND NOT attribute.atthasdef) THEN
    RAISE EXCEPTION 'DZ23_F5_RAZAO_SUBTRANSACAO_COLUMN';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS trigger_row
                  WHERE trigger_row.tgrelid = 'public.inventory_stock_movements'::pg_catalog.regclass
                    AND trigger_row.tgname = 'trg_inventory_stock_movements_ledger_xact' AND trigger_row.tgenabled = 'O'
                    AND trigger_row.tgfoid = 'dz23_private.inventory_movement_stamp_xact()'::pg_catalog.regprocedure) THEN
    RAISE EXCEPTION 'DZ23_F5_RAZAO_SUBTRANSACAO_TRIGGER';
  END IF;
  -- As três funções: SECURITY INVOKER, dono dz23_migrator, search_path fixo, sem EXECUTE para PUBLIC nem para o app;
  -- os gatilhos adiados conferem pela coluna e não pelo xmin.
  FOR v_function IN
    SELECT expected.signature FROM (VALUES
        ('dz23_private.inventory_movement_stamp_xact()'),
        ('dz23_private.enforce_inventory_item_stock_ledger()'),
        ('dz23_private.enforce_inventory_location_balance_ledger()')
      ) AS expected(signature)
     WHERE NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc AS function_row
        WHERE function_row.oid = pg_catalog.to_regprocedure(expected.signature)
          AND NOT function_row.prosecdef
          AND function_row.proowner = v_migrator
          AND function_row.proconfig = ARRAY['search_path=pg_catalog']
          AND NOT pg_catalog.has_function_privilege('public', function_row.oid, 'EXECUTE')
          AND NOT pg_catalog.has_function_privilege('dz23_app', function_row.oid, 'EXECUTE')
          AND pg_catalog.strpos(function_row.prosrc, 'xmin') = 0
          AND (expected.signature = 'dz23_private.inventory_movement_stamp_xact()'
               OR pg_catalog.strpos(function_row.prosrc, 'ledger_xact_id = pg_catalog.pg_current_xact_id()') > 0)
          AND (expected.signature <> 'dz23_private.enforce_inventory_location_balance_ledger()'
               OR pg_catalog.strpos(function_row.prosrc, 'movement.quantity = v_delta') > 0))
  LOOP
    RAISE EXCEPTION 'DZ23_F5_RAZAO_SUBTRANSACAO_FUNCTION:%', v_function;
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
    RAISE EXCEPTION 'DZ23_F5_RAZAO_SUBTRANSACAO_SECURITY_DEFINER_OWNER:%', v_function;
  END IF;
END
$f5b2_check$;

SET LOCAL search_path TO DEFAULT;
