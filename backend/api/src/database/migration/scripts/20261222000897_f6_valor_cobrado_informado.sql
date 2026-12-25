-- FIX-F6-RISCO b (R-F6-46 e R-F6-49): o valor cobrado que a pessoa informa no recebimento feito à mão de 01/01/2027 em diante. Migração
-- para a frente; roda na transação do motor, como dz23_migrator.
--
-- Por quê: de 2027 em diante a CBS e o IBS são cobrados por fora. Sem a nota, o custo digitado não os contém, e a conta do fornecedor
-- nascia menor do que ele cobra. A pessoa passa a informar o valor cobrado, e a devolução precisa voltar por ele, não pelo custo.
--
-- O que muda (nenhum dado é alterado, nenhuma tabela, coluna ou privilégio novo): purchase_receipt_line_reform_taxes, que já guarda a
-- parte de cada linha no valor cobrado, aceita a fonte 'informado', só na linha de recebimento MANUAL ainda em conferência e sem imposto
-- nem crédito (o imposto só se conhece pela nota). A linha do XML continua com 'vnftot' ou 'calculado'.
--
-- lock_timeout curto: o CHECK recriado lê a tabela, que só tem compras de 2027 em diante. Reversão manual:
-- scripts/down/20261222000897_f6_valor_cobrado_informado.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f6vci_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F6_VALOR_COBRADO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.purchase_receipt_line_reform_taxes') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F6_VALOR_COBRADO_DEPENDENCY_MISSING:%', 'impostos por fora da linha da compra (20261222000870)'
      USING HINT = 'A migração 20261222000870 precisa estar aplicada.';
  END IF;
END
$f6vci_role$;

ALTER TABLE public.purchase_receipt_line_reform_taxes DROP CONSTRAINT purchase_receipt_line_reform_taxes_source_check;
ALTER TABLE public.purchase_receipt_line_reform_taxes
  ADD CONSTRAINT purchase_receipt_line_reform_taxes_source_check CHECK (amount_due_source = ANY (ARRAY['vnftot'::text, 'calculado'::text, 'informado'::text]));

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

-- Conferência final (falha fechada): o CREATE OR REPLACE mantém dono, search_path e privilégios.
DO $f6vci_check$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
      WHERE n.nspname = 'dz23_private' AND p.proname = 'purchase_receipt_line_reform_taxes_guard' AND NOT p.prosecdef
        AND pg_catalog.pg_get_userbyid(p.proowner) = 'dz23_migrator' AND 'search_path=pg_catalog' = ANY (COALESCE(p.proconfig, ARRAY[]::text[]))
        AND NOT pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE')) THEN
    RAISE EXCEPTION 'DZ23_F6_VALOR_COBRADO_CHECK:funcao';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t WHERE t.tgrelid = 'public.purchase_receipt_line_reform_taxes'::pg_catalog.regclass
      AND t.tgname = 'trg_purchase_receipt_line_reform_taxes_guard' AND t.tgenabled <> 'D') THEN
    RAISE EXCEPTION 'DZ23_F6_VALOR_COBRADO_CHECK:gatilho';
  END IF;
END
$f6vci_check$;

SET LOCAL search_path TO DEFAULT;
