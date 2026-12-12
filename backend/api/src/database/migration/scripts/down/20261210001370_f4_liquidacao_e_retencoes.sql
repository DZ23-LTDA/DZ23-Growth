-- Desfaz a 20261210001370_f4_liquidacao_e_retencoes.sql (F4-H4). NÃO é aplicado pelo motor (o motor só lê os .sql da pasta
-- scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261210001370_f4_liquidacao_e_retencoes.sql  COMMIT;
-- Depois apague a linha 20261210001370_f4_liquidacao_e_retencoes.sql de schema_migrations e volte o código
-- (backend/api/src/finance/withholding, finance/returns, fiscal/settlement, o ramo "baixa sem caixa" do razão e as origens novas).
--
-- RECUSA (DZ23_F4_LIQUIDACAO_RETENCOES_DOWN_HAS_ROWS) enquanto houver QUALQUER vínculo nota × liquidação, baixa ou estorno de
-- fonte 'retencao'/'devolucao', título de origem 'nota_fiscal'/'nota_recebida' ou categoria de sistema do contrato: são
-- lançamentos do razão (só-inserção) e prova do que a nota fez no financeiro; o down os deixaria sem regra que os aceite.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4h4_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_LIQUIDACAO_RETENCOES_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f4h4_down_role$;

-- O migrador tem as políticas *_migrator (USING true): a contagem vê todas as empresas.
DO $f4h4_down_data$
DECLARE
  v_rows bigint;
BEGIN
  SELECT (SELECT pg_catalog.count(*) FROM public.fiscal_settlement_links)
       + (SELECT pg_catalog.count(*) FROM public.fin_settlements WHERE source IN ('retencao', 'devolucao') OR bank_account_id IS NULL)
       + (SELECT pg_catalog.count(*) FROM public.fin_documents WHERE origin IN ('nota_fiscal', 'nota_recebida'))
       + (SELECT pg_catalog.count(*) FROM public.fin_categories WHERE system_key IN ('impostos_retidos', 'devolucoes_notas'))
    INTO v_rows;
  IF v_rows > 0 THEN
    RAISE EXCEPTION 'DZ23_F4_LIQUIDACAO_RETENCOES_DOWN_HAS_ROWS:%', v_rows
      USING HINT = 'Há vínculo, baixa sem caixa, título ou categoria do contrato fiscal gravado; o down apagaria o histórico. Nada foi desfeito.';
  END IF;
END
$f4h4_down_data$;

DROP TABLE public.fiscal_settlement_links;
DROP FUNCTION dz23_private.f4_finance_system_category(text, text, text);

-- fin_settlement_apply volta ao corpo da 20261203000300 (estorno com <> na conta; sem a fonte).
CREATE OR REPLACE FUNCTION dz23_private.fin_settlement_apply() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $apply$
DECLARE
  v_status text;
  v_amount bigint;
  v_paid bigint;
  v_opening date;
  v_original public.fin_settlements%ROWTYPE;
BEGIN
  SELECT installment.status, installment.amount_cents INTO v_status, v_amount
    FROM public.fin_installments AS installment
   WHERE installment.tenant_id = NEW.tenant_id AND installment.company_id = NEW.company_id AND installment.id = NEW.installment_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'FINANCE_REF_NOT_FOUND' USING ERRCODE = '23503', HINT = 'DZ23_FINANCE_REF_NOT_FOUND', DETAIL = 'Parcela da baixa não existe nesta empresa.';
  END IF;

  IF NEW.kind = 'baixa' THEN
    IF v_status NOT IN ('aberta', 'parcial') THEN
      RAISE EXCEPTION 'INSTALLMENT_NOT_OPEN' USING ERRCODE = '23514', HINT = 'DZ23_INSTALLMENT_NOT_OPEN',
        DETAIL = 'Só dá para baixar parcela aberta ou parcial.';
    END IF;
  ELSE
    SELECT original.* INTO v_original FROM public.fin_settlements AS original
     WHERE original.tenant_id = NEW.tenant_id AND original.company_id = NEW.company_id AND original.id = NEW.reversal_of;
    IF NOT FOUND OR v_original.kind <> 'baixa' OR v_original.installment_id <> NEW.installment_id
       OR v_original.bank_account_id <> NEW.bank_account_id OR v_original.method <> NEW.method
       OR v_original.principal_cents <> NEW.principal_cents OR v_original.fine_cents <> NEW.fine_cents
       OR v_original.interest_cents <> NEW.interest_cents OR v_original.discount_cents <> NEW.discount_cents
       OR v_original.total_cents <> NEW.total_cents THEN
      RAISE EXCEPTION 'SETTLEMENT_REVERSAL_MISMATCH' USING ERRCODE = '23514', HINT = 'DZ23_SETTLEMENT_REVERSAL_MISMATCH',
        DETAIL = 'O estorno repete a baixa original: mesma parcela, conta, forma e valores.';
    END IF;
    IF v_status NOT IN ('aberta', 'parcial', 'paga') THEN
      RAISE EXCEPTION 'INSTALLMENT_STATUS_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_INSTALLMENT_STATUS_INVALID',
        DETAIL = 'Parcela cancelada ou renegociada não recebe estorno.';
    END IF;
  END IF;

  SELECT account.opening_date INTO v_opening FROM public.fin_bank_accounts AS account
   WHERE account.tenant_id = NEW.tenant_id AND account.company_id = NEW.company_id AND account.id = NEW.bank_account_id;
  IF FOUND AND NEW.paid_on < v_opening THEN
    RAISE EXCEPTION 'DZ23_FIN_BEFORE_OPENING' USING ERRCODE = '23514', HINT = 'DZ23_FINANCE_BEFORE_OPENING',
      DETAIL = 'A data da baixa é anterior à abertura da conta.';
  END IF;

  SELECT COALESCE(pg_catalog.sum(CASE WHEN settlement.kind = 'baixa' THEN settlement.principal_cents ELSE -settlement.principal_cents END), 0)
    INTO v_paid
    FROM public.fin_settlements AS settlement
   WHERE settlement.tenant_id = NEW.tenant_id AND settlement.company_id = NEW.company_id AND settlement.installment_id = NEW.installment_id;
  IF v_paid > v_amount THEN
    RAISE EXCEPTION 'SETTLEMENT_EXCEEDS_OPEN' USING ERRCODE = '23514', HINT = 'DZ23_SETTLEMENT_EXCEEDS_OPEN',
      DETAIL = 'O valor baixado passa do aberto da parcela.';
  END IF;
  IF v_paid < 0 THEN
    RAISE EXCEPTION 'SETTLEMENT_REVERSAL_MISMATCH' USING ERRCODE = '23514', HINT = 'DZ23_SETTLEMENT_REVERSAL_MISMATCH',
      DETAIL = 'O estorno passaria o pago para menos de zero.';
  END IF;

  UPDATE public.fin_installments AS installment
     SET paid_cents = v_paid,
         status = CASE
           WHEN installment.status NOT IN ('aberta', 'parcial', 'paga') THEN installment.status
           WHEN v_paid = 0 THEN 'aberta'
           WHEN v_paid = installment.amount_cents THEN 'paga'
           ELSE 'parcial'
         END,
         updated_by = NEW.created_by
   WHERE installment.tenant_id = NEW.tenant_id AND installment.company_id = NEW.company_id AND installment.id = NEW.installment_id;
  RETURN NULL;
END;
$apply$;
ALTER FUNCTION dz23_private.fin_settlement_apply() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_settlement_apply() FROM PUBLIC;

ALTER TABLE public.fin_settlements DROP CONSTRAINT fin_settlements_no_cash_amounts_check;
ALTER TABLE public.fin_settlements DROP CONSTRAINT fin_settlements_cash_account_check;
ALTER TABLE public.fin_settlements ALTER COLUMN bank_account_id SET NOT NULL;
ALTER TABLE public.fin_settlements DROP CONSTRAINT fin_settlements_source_check;
ALTER TABLE public.fin_settlements
  ADD CONSTRAINT fin_settlements_source_check CHECK (source = ANY (ARRAY['manual'::text, 'conciliacao'::text, 'cobranca'::text, 'pdv'::text, 'lote'::text, 'migracao'::text, 'renegociacao'::text]));

DROP INDEX public.fin_documents_fiscal_credit_key;
ALTER TABLE public.fin_documents DROP CONSTRAINT fin_documents_fiscal_ref_check;
ALTER TABLE public.fin_documents DROP CONSTRAINT fin_documents_origin_check;
ALTER TABLE public.fin_documents
  ADD CONSTRAINT fin_documents_origin_check CHECK (origin = ANY (ARRAY['manual'::text, 'venda'::text, 'contrato'::text, 'pdv'::text, 'comissao'::text, 'conciliacao'::text, 'dda'::text, 'importacao'::text, 'migracao'::text, 'renegociacao'::text, 'recorrencia'::text, 'agente'::text, 'cobranca'::text]));

SET LOCAL search_path TO DEFAULT;
