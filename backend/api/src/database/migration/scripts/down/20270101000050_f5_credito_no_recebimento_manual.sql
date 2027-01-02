-- Desfaz a 20270101000050_f5_credito_no_recebimento_manual.sql. NÃO é aplicado pelo motor (o motor só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação,
-- como dz23_migrator, no psql cada comando na sua linha:
--   BEGIN;
--   \i down/20270101000050_f5_credito_no_recebimento_manual.sql
--   COMMIT;
-- Depois apague a linha 20270101000050_f5_credito_no_recebimento_manual.sql de schema_migrations e volte o código de purchases/receipts/.
--
-- Recusa fora de transação explícita (DZ23_F5_CREDITO_MANUAL_DOWN_NOT_IN_TRANSACTION) e recusa se já houver recebimento com os dados da nota
-- (DZ23_F5_CREDITO_MANUAL_DOWN_HAS_ROWS): sem eles não se sabe por que o custo é menor que a conta.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
SELECT pg_catalog.set_config('dz23.f5_crm_down_xid', pg_catalog.txid_current()::text, true);
DO $f5crm_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_CREDITO_MANUAL_MIGRATION_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.current_setting('dz23.f5_crm_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F5_CREDITO_MANUAL_DOWN_NOT_IN_TRANSACTION' USING HINT = 'Rode numa transação explícita (BEGIN; \i …; COMMIT;).';
  END IF;
  LOCK TABLE public.purchase_receipt_lines, public.purchase_receipt_line_reform_taxes IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM public.purchase_receipt_lines WHERE invoice_issued_on IS NOT NULL)
     OR EXISTS (SELECT 1 FROM public.purchase_receipt_line_reform_taxes WHERE amount_due_source = 'digitado') THEN
    RAISE EXCEPTION 'DZ23_F5_CREDITO_MANUAL_DOWN_HAS_ROWS'
      USING HINT = 'Há recebimento feito à mão com os dados da nota; o down perderia o crédito abatido. Exporte e trate antes.';
  END IF;
  ALTER TABLE public.purchase_receipt_line_reform_taxes DROP CONSTRAINT purchase_receipt_line_reform_taxes_issued_check;
  ALTER TABLE public.purchase_receipt_line_reform_taxes ADD CONSTRAINT purchase_receipt_line_reform_taxes_issued_check CHECK (issued_on >= '2027-01-01'::date);
  ALTER TABLE public.purchase_receipt_line_reform_taxes DROP CONSTRAINT purchase_receipt_line_reform_taxes_source_check;
  ALTER TABLE public.purchase_receipt_line_reform_taxes
    ADD CONSTRAINT purchase_receipt_line_reform_taxes_source_check CHECK (amount_due_source = ANY (ARRAY['vnftot'::text, 'calculado'::text, 'informado'::text]));
  ALTER TABLE public.purchase_receipt_lines DROP CONSTRAINT purchase_receipt_lines_invoice_tax_check;
  ALTER TABLE public.purchase_receipt_lines
    DROP COLUMN credit_cofins_cents,
    DROP COLUMN credit_pis_cents,
    DROP COLUMN credit_icms_cents,
    DROP COLUMN invoice_own_use,
    DROP COLUMN invoice_pis_cofins_taxed,
    DROP COLUMN invoice_icms_cents,
    DROP COLUMN invoice_supplier_regime,
    DROP COLUMN invoice_issued_on;
END
$f5crm_down$;

-- A função como a 20261222000897 a deixou. Se o bloco acima recusou, a transação já está abortada e isto não roda.
DO $f5crm_down_guard$
BEGIN
  IF pg_catalog.current_setting('dz23.f5_crm_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F5_CREDITO_MANUAL_DOWN_NOT_IN_TRANSACTION';
  END IF;
END
$f5crm_down_guard$;
CREATE OR REPLACE FUNCTION dz23_private.purchase_receipt_line_reform_taxes_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    IF CURRENT_USER = 'dz23_migrator' AND TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'PURCHASE_REFORM_TAXES_APPEND_ONLY' USING ERRCODE = '42501', HINT = 'DZ23_PURCHASE_REFORM_TAXES_APPEND_ONLY',
      DETAIL = 'Os impostos da linha da entrada são só de inserção: eles vêm da nota.';
  END IF;
  IF CURRENT_USER <> 'dz23_migrator' THEN
    PERFORM 1 FROM public.purchase_receipt_lines AS line
      JOIN public.purchase_receipts AS receipt ON receipt.tenant_id = line.tenant_id AND receipt.company_id = line.company_id AND receipt.id = line.receipt_id
     WHERE line.tenant_id = NEW.tenant_id AND line.company_id = NEW.company_id AND line.id = NEW.receipt_line_id AND line.receipt_id = NEW.receipt_id
       AND receipt.status = 'em_conferencia'
       AND ((NEW.amount_due_source <> 'informado' AND line.xml_item_number IS NOT NULL AND receipt.source = 'xml')
         OR (NEW.amount_due_source = 'informado' AND line.xml_item_number IS NULL AND receipt.source = 'manual' AND NEW.treatment = 'soma_ao_custo'
             AND NEW.credit_status = 'sem_credito' AND NEW.added_to_cost_cents = 0
             AND NEW.cbs_cents = 0 AND NEW.ibs_cents = 0 AND NEW.mono_cbs_cents = 0 AND NEW.mono_ibs_cents = 0 AND NEW.selective_cents = 0));
    IF NOT FOUND THEN
      RAISE EXCEPTION 'PURCHASE_REFORM_TAXES_LINE_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_REFORM_TAXES_LINE_INVALID',
        DETAIL = 'Os impostos entram junto com a linha do XML; no recebimento feito à mão só entra a parte do valor cobrado informado, sem imposto.';
    END IF;
  END IF;
  RETURN NEW;
END;
$guard$;

COMMENT ON COLUMN public.purchase_receipt_line_reform_taxes.amount_due_source IS
  'De onde veio o valor cobrado: vnftot ou calculado (entrada por XML) ou informado (a pessoa informou no recebimento feito à mão, sem a nota).';

SET LOCAL search_path TO DEFAULT;
