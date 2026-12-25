-- Desfaz a 20261222000897_f6_valor_cobrado_informado.sql (FIX-F6-RISCO b). NÃO é aplicado pelo motor (o motor só lê os .sql da pasta
-- scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261222000897_f6_valor_cobrado_informado.sql  COMMIT;
-- Depois apague a linha 20261222000897_f6_valor_cobrado_informado.sql de schema_migrations e volte o código de purchases/receipts/.
--
-- Recusa fora de transação explícita (DZ23_F6_VALOR_COBRADO_DOWN_NOT_IN_TRANSACTION) e recusa se já houver valor cobrado informado
-- (DZ23_F6_VALOR_COBRADO_DOWN_HAS_ROWS): sem ele, a devolução dessa compra voltaria pelo custo e sobraria conta em aberto.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
SELECT pg_catalog.set_config('dz23.f6_down_xid', pg_catalog.txid_current()::text, true);
DO $f6vci_down$
DECLARE
  v_rows bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F6_VALOR_COBRADO_MIGRATION_ROLE:%', CURRENT_USER USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f6_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F6_VALOR_COBRADO_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261222000897_f6_valor_cobrado_informado.sql  depois  COMMIT;';
  END IF;
  LOCK TABLE public.purchase_receipt_line_reform_taxes IN ACCESS EXCLUSIVE MODE;
  SELECT pg_catalog.count(*) INTO v_rows FROM public.purchase_receipt_line_reform_taxes AS t WHERE t.amount_due_source = 'informado';
  IF v_rows > 0 THEN
    RAISE EXCEPTION 'DZ23_F6_VALOR_COBRADO_DOWN_HAS_ROWS:%', v_rows
      USING HINT = 'Há recebimento feito à mão com o valor cobrado informado; o down perderia por quanto a devolução volta. Exporte e trate antes.';
  END IF;
  -- O CHECK como a 20261222000870 o criou.
  ALTER TABLE public.purchase_receipt_line_reform_taxes DROP CONSTRAINT purchase_receipt_line_reform_taxes_source_check;
  ALTER TABLE public.purchase_receipt_line_reform_taxes
    ADD CONSTRAINT purchase_receipt_line_reform_taxes_source_check CHECK (amount_due_source = ANY (ARRAY['vnftot'::text, 'calculado'::text]));
  COMMENT ON COLUMN public.purchase_receipt_line_reform_taxes.amount_due_source IS NULL;
END
$f6vci_down$;

-- A função como a 20261222000870 a criou. Se o bloco acima recusou, a transação já está abortada e isto não roda.
DO $f6vci_down_guard$
BEGIN
  IF pg_catalog.current_setting('dz23.f6_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'purchase_receipt_line_reform_taxes_source_check'
                 AND pg_catalog.pg_get_constraintdef(oid) LIKE '%informado%') THEN
    RAISE EXCEPTION 'DZ23_F6_VALOR_COBRADO_DOWN_NOT_IN_TRANSACTION';
  END IF;
END
$f6vci_down_guard$;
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
       AND line.xml_item_number IS NOT NULL AND receipt.source = 'xml' AND receipt.status = 'em_conferencia';
    IF NOT FOUND THEN
      RAISE EXCEPTION 'PURCHASE_REFORM_TAXES_LINE_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_REFORM_TAXES_LINE_INVALID',
        DETAIL = 'Os impostos entram junto com a linha do XML, no recebimento que está sendo registrado.';
    END IF;
  END IF;
  RETURN NEW;
END;
$guard$;

SET LOCAL search_path TO DEFAULT;
