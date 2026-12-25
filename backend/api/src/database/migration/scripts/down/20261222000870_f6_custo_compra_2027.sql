-- Desfaz a 20261222000870_f6_custo_compra_2027.sql (FIX-CUSTO-2027). NÃO é aplicado pelo motor (o motor só lê os .sql da pasta
-- scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261222000870_f6_custo_compra_2027.sql  COMMIT;
-- Depois apague a linha 20261222000870_f6_custo_compra_2027.sql de schema_migrations e volte o código (backend/shared/src/
-- acquisition-reform.ts e quem o usa em purchases/, fiscal/received/ e fiscal-focus/).
--
-- Recusa fora de transação explícita (DZ23_F6_CUSTO_2027_DOWN_NOT_IN_TRANSACTION) e recusa se já houver imposto de linha, valor devido
-- de nota de 2027 em diante ou devolução com a parte da conta (DZ23_F6_CUSTO_2027_DOWN_HAS_ROWS): apagar perderia o crédito a confirmar
-- e o valor cobrado. A marca 'vnf' das notas de 2026 não conta: ela só repete que vale o total de sempre.
--
-- A guarda e todas as mudanças estão no mesmo bloco DO: se a guarda recusa, nada mais roda.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
SELECT pg_catalog.set_config('dz23.f6_down_xid', pg_catalog.txid_current()::text, true);
DO $f6c27_down$
DECLARE
  v_taxes bigint;
  v_notes bigint;
  v_returns bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F6_CUSTO_2027_MIGRATION_ROLE:%', CURRENT_USER USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f6_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F6_CUSTO_2027_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261222000870_f6_custo_compra_2027.sql  depois  COMMIT;';
  END IF;

  -- As notas recebidas têm FORCE RLS sem política do migrador: "vazio" lido sob RLS mentiria. NO FORCE só durante a contagem.
  LOCK TABLE public.fiscal_received_documents IN ACCESS EXCLUSIVE MODE;
  ALTER TABLE public.fiscal_received_documents NO FORCE ROW LEVEL SECURITY;
  PERFORM pg_catalog.set_config('row_security', 'off', true);
  SELECT pg_catalog.count(*) INTO v_notes FROM public.fiscal_received_documents AS r WHERE r.amount_due_cents IS NOT NULL;
  PERFORM pg_catalog.set_config('row_security', 'on', true);
  ALTER TABLE public.fiscal_received_documents FORCE ROW LEVEL SECURITY;
  SELECT pg_catalog.count(*) INTO v_taxes FROM public.purchase_receipt_line_reform_taxes;
  SELECT pg_catalog.count(*) INTO v_returns FROM public.purchase_return_lines AS l WHERE l.payable_value_cents IS NOT NULL;
  IF v_taxes + v_notes + v_returns > 0 THEN
    RAISE EXCEPTION 'DZ23_F6_CUSTO_2027_DOWN_HAS_ROWS:%', v_taxes + v_notes + v_returns
      USING HINT = 'Há compra de nota de 2027 em diante gravada; o down apagaria o crédito a confirmar e o valor devido. Exporte e trate antes.';
  END IF;

  DROP TRIGGER trg_purchase_returns_payable_guard ON public.purchase_returns;
  DROP TRIGGER trg_purchase_return_lines_payable_guard ON public.purchase_return_lines;
  DROP FUNCTION dz23_private.purchase_return_payable_guard();
  DROP FUNCTION dz23_private.purchase_return_line_payable_guard();
  REVOKE UPDATE (payable_value_cents) ON TABLE public.purchase_returns FROM dz23_app;
  ALTER TABLE public.purchase_returns DROP CONSTRAINT purchase_returns_finance_check;
  ALTER TABLE public.purchase_returns DROP COLUMN payable_value_cents;
  ALTER TABLE public.purchase_return_lines DROP COLUMN payable_value_cents;
  -- O CHECK como a 20261213000900 o criou.
  ALTER TABLE public.purchase_returns ADD CONSTRAINT purchase_returns_finance_check CHECK (finance_outcome IS NULL
      OR (finance_outcome = 'sem_financeiro'::text AND abated_cents = 0 AND supplier_credit_cents = 0 AND credit_document_id IS NULL)
      OR (finance_outcome = 'sem_valor'::text AND value_cents = 0 AND abated_cents = 0 AND supplier_credit_cents = 0 AND credit_document_id IS NULL)
      OR (finance_outcome = 'abatimento'::text AND abated_cents > 0 AND supplier_credit_cents = 0 AND credit_document_id IS NULL AND abated_cents = value_cents)
      OR (finance_outcome = 'credito_fornecedor'::text AND abated_cents = 0 AND supplier_credit_cents > 0 AND credit_document_id IS NOT NULL AND supplier_credit_cents = value_cents)
      OR (finance_outcome = 'misto'::text AND abated_cents > 0 AND supplier_credit_cents > 0 AND credit_document_id IS NOT NULL
          AND abated_cents + supplier_credit_cents = value_cents));

  DROP TABLE public.purchase_receipt_line_reform_taxes;
  DROP FUNCTION dz23_private.purchase_receipt_line_reform_taxes_guard();

  DROP TRIGGER trg_fiscal_received_amount_due_guard ON public.fiscal_received_documents;
  DROP FUNCTION dz23_private.fiscal_received_amount_due_guard();
  REVOKE UPDATE (amount_due_source, amount_due_cents) ON TABLE public.fiscal_received_documents FROM dz23_app;
  ALTER TABLE public.fiscal_received_documents DROP CONSTRAINT fiscal_received_documents_amount_due_check;
  ALTER TABLE public.fiscal_received_documents DROP COLUMN amount_due_cents, DROP COLUMN amount_due_source;
END
$f6c27_down$;

SET LOCAL search_path TO DEFAULT;
