-- Reversão manual de 20261213001200_f5_corte_legado.sql (F5-L1). Roda como dz23_migrator, numa transação explícita.
-- Volta ao convívio da onda anterior: o JSON antigo de compras e agenda volta a aceitar gravação; os gatilhos de convivência
-- reais ↔ centavos da D1 voltam no lugar dos que recusam a coluna antiga; terminal_id volta a aceitar nulo com o gatilho de
-- preenchimento (as funções da D1 ficaram); movimento sem depósito volta a ser aceito; o CHECK "saldo zero ⇒ valor zero" sai
-- (a regra continua no gatilho do caminho novo, B1).
-- O que NÃO volta (dado que só existe no caminho novo e é reprodutível): os pedidos migrados (purchase_orders com
-- legacy_source = 'workspace', mesmo id do JSON) e os agendamentos convertidos (appointments.legacy_record_id) ficam — o
-- histórico do pedido é só-inserção e o agendamento não se apaga; subir a L1 de novo os reconhece pelo id ("já migrado").
-- O relatório desta migração sai (subir de novo o refaz).
--
-- Padrão F5 (FIX-F5-O3, M2): a marca da transação, a guarda e TODAS as mudanças estão no MESMO bloco DO. Se a guarda recusa,
-- nada mais roda. A guarda confere o papel ANTES da transação (quem não é migrador recebe a mensagem do papel).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
SELECT pg_catalog.set_config('dz23.f5_down_xid', pg_catalog.txid_current()::text, true);
DO $f5l1_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_CORTE_LEGADO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode a reversão como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f5_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F5_CORTE_LEGADO_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261213001200_f5_corte_legado.sql  depois  COMMIT;';
  END IF;

  -- 7. Relatório desta migração.
  DELETE FROM public.legacy_migration_reports WHERE migration = '20261213001200';

  -- 6. Estoque.
  ALTER TABLE public.inventory_item_stock DROP CONSTRAINT inventory_item_stock_zero_value_check;
  DROP TRIGGER trg_inventory_stock_movements_location_required ON public.inventory_stock_movements;
  DROP FUNCTION dz23_private.f5_inventory_movement_requires_location();

  -- 5. Terminal do turno: volta o gatilho de preenchimento da D1 (a função ficou).
  DROP TRIGGER trg_pos_cash_registers_terminal_check ON public.pos_cash_registers;
  DROP FUNCTION dz23_private.f5_pos_register_terminal_check();
  ALTER TABLE public.pos_cash_registers ALTER COLUMN terminal_id DROP NOT NULL;
  COMMENT ON COLUMN public.pos_cash_registers.terminal_id IS NULL;
  CREATE TRIGGER trg_pos_cash_registers_terminal BEFORE INSERT OR UPDATE OF terminal_id, business_unit_id ON public.pos_cash_registers
    FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_pos_register_terminal();

  -- 4. Dinheiro do PDV: voltam os gatilhos de convivência da D1 (a função ficou).
  DROP TRIGGER trg_pos_cash_registers_money_readonly ON public.pos_cash_registers;
  DROP TRIGGER trg_pos_cash_movements_money_readonly ON public.pos_cash_movements;
  DROP TRIGGER trg_pos_sales_money_readonly ON public.pos_sales;
  DROP TRIGGER trg_pos_sale_items_money_readonly ON public.pos_sale_items;
  DROP TRIGGER trg_pos_sale_payments_money_readonly ON public.pos_sale_payments;
  DROP TRIGGER trg_pos_finance_ledger_entries_money_readonly ON public.pos_finance_ledger_entries;
  DROP FUNCTION dz23_private.f5_pos_money_columns_readonly();
  CREATE TRIGGER trg_pos_cash_registers_money_sync BEFORE INSERT OR UPDATE ON public.pos_cash_registers
    FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_pos_money_columns_sync('initial_amount', 'expected_amount', 'informed_amount', 'difference');
  CREATE TRIGGER trg_pos_cash_movements_money_sync BEFORE INSERT OR UPDATE ON public.pos_cash_movements
    FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_pos_money_columns_sync('amount');
  CREATE TRIGGER trg_pos_sales_money_sync BEFORE INSERT OR UPDATE ON public.pos_sales
    FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_pos_money_columns_sync('discount', 'subtotal', 'total');
  CREATE TRIGGER trg_pos_sale_items_money_sync BEFORE INSERT OR UPDATE ON public.pos_sale_items
    FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_pos_money_columns_sync('unit_price', 'discount=0');
  CREATE TRIGGER trg_pos_sale_payments_money_sync BEFORE INSERT OR UPDATE ON public.pos_sale_payments
    FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_pos_money_columns_sync('amount');
  CREATE TRIGGER trg_pos_finance_ledger_entries_money_sync BEFORE INSERT OR UPDATE ON public.pos_finance_ledger_entries
    FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_pos_money_columns_sync('amount');

  -- 3. JSON antigo de compras e agenda volta a aceitar gravação.
  DROP TRIGGER trg_workspace_records_f5_retired_resources ON public.workspace_records;
  DROP FUNCTION dz23_private.f5_refuse_retired_workspace_write();
END
$f5l1_down$;

SET LOCAL search_path TO DEFAULT;
