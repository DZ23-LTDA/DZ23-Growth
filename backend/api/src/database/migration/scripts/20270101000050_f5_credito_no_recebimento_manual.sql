-- Crédito de imposto no recebimento feito à mão. Migração para a frente; roda na transação do motor, como dz23_migrator.
--
-- Por quê: a entrada por XML abate do custo o ICMS, o PIS e a Cofins que o regime da empresa recupera (CPC 16). O recebimento feito à mão passa a
-- guardar o que a pessoa lê na nota de papel e o crédito que o servidor calculou, para dar o mesmo custo.
--
-- O que muda (nenhum dado existente é alterado):
-- 1. purchase_receipt_lines ganha oito colunas que andam juntas (todas ou nenhuma) e só na linha feita à mão. dz23_app não tem UPDATE nelas: a
--    conferência troca a linha inteira, e a linha confirmada não muda.
-- 2. purchase_receipt_line_reform_taxes, que guarda a parte de cada linha no valor cobrado, aceita a fonte 'digitado': o valor da compra como
--    digitado, para a conta e a devolução não diminuírem junto com o custo do estoque.
--
-- lock_timeout curto: os CHECKs novos leem purchase_receipt_lines uma vez. Reversão manual: scripts/down/20270101000050_f5_credito_no_recebimento_manual.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f5crm_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_CREDITO_MANUAL_MIGRATION_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.purchase_receipt_line_reform_taxes') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F5_CREDITO_MANUAL_DEPENDENCY_MISSING:%', 'valor cobrado do recebimento (20261222000897)'
      USING HINT = 'A migração 20261222000897 precisa estar aplicada.';
  END IF;
END
$f5crm_role$;

ALTER TABLE public.purchase_receipt_lines
  ADD COLUMN invoice_issued_on date,
  ADD COLUMN invoice_supplier_regime text,
  ADD COLUMN invoice_icms_cents bigint,
  ADD COLUMN invoice_pis_cofins_taxed boolean,
  ADD COLUMN invoice_own_use boolean,
  ADD COLUMN credit_icms_cents bigint,
  ADD COLUMN credit_pis_cents bigint,
  ADD COLUMN credit_cofins_cents bigint;
ALTER TABLE public.purchase_receipt_lines
  ADD CONSTRAINT purchase_receipt_lines_invoice_tax_check CHECK (
    pg_catalog.num_nulls(invoice_issued_on, invoice_supplier_regime, invoice_icms_cents, invoice_pis_cofins_taxed, invoice_own_use, credit_icms_cents, credit_pis_cents, credit_cofins_cents) = 8
    OR (pg_catalog.num_nulls(invoice_issued_on, invoice_supplier_regime, invoice_icms_cents, invoice_pis_cofins_taxed, invoice_own_use, credit_icms_cents, credit_pis_cents, credit_cofins_cents) = 0
      AND xml_item_number IS NULL AND invoice_supplier_regime = ANY (ARRAY['normal'::text, 'simples'::text, 'mei'::text])
      AND invoice_icms_cents BETWEEN 0 AND 99999999999999 AND credit_icms_cents IN (0, invoice_icms_cents)
      AND credit_pis_cents BETWEEN 0 AND 99999999999999 AND credit_cofins_cents BETWEEN 0 AND 99999999999999
      AND (NOT invoice_own_use OR credit_icms_cents + credit_pis_cents + credit_cofins_cents = 0)
      AND (credit_pis_cents + credit_cofins_cents = 0 OR (invoice_pis_cofins_taxed AND invoice_supplier_regime <> 'mei'::text))));

COMMENT ON COLUMN public.purchase_receipt_lines.invoice_issued_on IS 'Data da nota de papel do recebimento feito à mão; NULL = a pessoa não informou os dados da nota.';
COMMENT ON COLUMN public.purchase_receipt_lines.invoice_icms_cents IS 'ICMS do item na nota de papel (o destacado ou, do fornecedor do Simples, o crédito permitido).';
COMMENT ON COLUMN public.purchase_receipt_lines.invoice_own_use IS 'A compra do item é para uso da empresa (material de uso ou bem do ativo), sem crédito automático; false = para revender ou produzir.';
COMMENT ON COLUMN public.purchase_receipt_lines.credit_icms_cents IS 'ICMS abatido do custo da linha; com o PIS e a Cofins, completa o valor cobrado: custo + créditos.';

ALTER TABLE public.purchase_receipt_line_reform_taxes DROP CONSTRAINT purchase_receipt_line_reform_taxes_source_check;
ALTER TABLE public.purchase_receipt_line_reform_taxes
  ADD CONSTRAINT purchase_receipt_line_reform_taxes_source_check CHECK (amount_due_source = ANY (ARRAY['vnftot'::text, 'calculado'::text, 'informado'::text, 'digitado'::text]));
ALTER TABLE public.purchase_receipt_line_reform_taxes DROP CONSTRAINT purchase_receipt_line_reform_taxes_issued_check;
ALTER TABLE public.purchase_receipt_line_reform_taxes
  ADD CONSTRAINT purchase_receipt_line_reform_taxes_issued_check CHECK (issued_on >= '2027-01-01'::date OR amount_due_source = 'digitado'::text);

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
       AND ((NEW.amount_due_source NOT IN ('informado', 'digitado') AND line.xml_item_number IS NOT NULL AND receipt.source = 'xml')
         OR (NEW.amount_due_source IN ('informado', 'digitado') AND line.xml_item_number IS NULL AND receipt.source = 'manual' AND NEW.treatment = 'soma_ao_custo'
             AND NEW.credit_status = 'sem_credito' AND NEW.added_to_cost_cents = 0
             AND NEW.cbs_cents = 0 AND NEW.ibs_cents = 0 AND NEW.mono_cbs_cents = 0 AND NEW.mono_ibs_cents = 0 AND NEW.selective_cents = 0));
    IF NOT FOUND THEN
      RAISE EXCEPTION 'PURCHASE_REFORM_TAXES_LINE_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_REFORM_TAXES_LINE_INVALID',
        DETAIL = 'Os impostos entram junto com a linha do XML; no recebimento feito à mão só entra a parte do valor cobrado, informado ou digitado, sem imposto.';
    END IF;
  END IF;
  RETURN NEW;
END;
$guard$;

COMMENT ON COLUMN public.purchase_receipt_line_reform_taxes.amount_due_source IS
  'De onde veio o valor cobrado: vnftot ou calculado (entrada por XML), informado (a pessoa informou no recebimento feito à mão, sem a nota) ou digitado (o valor da compra como digitado, quando o custo saiu sem o crédito de imposto).';

-- Conferência final (falha fechada): dz23_app insere as colunas novas, mas não as altera; a função mantém dono, search_path e privilégios.
DO $f5crm_check$
DECLARE
  v_name text;
BEGIN
  FOREACH v_name IN ARRAY ARRAY['invoice_issued_on', 'invoice_supplier_regime', 'invoice_icms_cents', 'invoice_pis_cofins_taxed', 'invoice_own_use', 'credit_icms_cents', 'credit_pis_cents', 'credit_cofins_cents'] LOOP
    IF NOT pg_catalog.has_column_privilege('dz23_app', 'public.purchase_receipt_lines', v_name, 'INSERT')
       OR pg_catalog.has_column_privilege('dz23_app', 'public.purchase_receipt_lines', v_name, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F5_CREDITO_MANUAL_CHECK:privilegio:%', v_name;
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
      WHERE n.nspname = 'dz23_private' AND p.proname = 'purchase_receipt_line_reform_taxes_guard' AND NOT p.prosecdef
        AND pg_catalog.pg_get_userbyid(p.proowner) = 'dz23_migrator' AND 'search_path=pg_catalog' = ANY (COALESCE(p.proconfig, ARRAY[]::text[]))
        AND NOT pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE')) THEN
    RAISE EXCEPTION 'DZ23_F5_CREDITO_MANUAL_CHECK:funcao';
  END IF;
END
$f5crm_check$;

SET LOCAL search_path TO DEFAULT;
