-- Desfaz a 20261203000900_f3_comissao_pdv_razao.sql (F3-C2). NÃO é aplicado pelo motor (o motor só lê
-- os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261203000900_f3_comissao_pdv_razao.sql  COMMIT;
-- Depois apague a linha 20261203000900_f3_comissao_pdv_razao.sql de schema_migrations e volte o código
-- (finance/pos-finance-ledger.service.ts, pos/pos-ledger-receivables.ts e a CommissionPayablesPort no app.ts).
--
-- ATENÇÃO: os vínculos com o razão somem. Os títulos já lançados no razão (fin_documents de origem
-- 'pdv' e 'comissao') ficam, mas o PDV e a comissão deixam de achá-los: venda do PDV feita depois da C2
-- (linha 'pos_sale' sem workspace_record_id) não é mais estornada no financeiro pelo código antigo. Só
-- rode antes de qualquer venda do PDV ou pagamento de comissão no razão, ou estorne-os antes à mão.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3c2_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_COMISSAO_PDV_RAZAO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f3c2_down_role$;

DROP TRIGGER trg_pos_finance_entries_installment_guard ON public.pos_finance_ledger_entries;
DROP TRIGGER trg_commission_payouts_installment_guard ON public.commission_payouts;
DROP FUNCTION dz23_private.f3_pos_finance_entry_installment_guard();
DROP FUNCTION dz23_private.f3_commission_payout_installment_guard();

DROP INDEX public.pos_finance_ledger_entries_fin_installment_idx;
ALTER TABLE public.pos_finance_ledger_entries DROP CONSTRAINT pos_finance_ledger_entries_title_ref_check;
ALTER TABLE public.pos_finance_ledger_entries DROP CONSTRAINT pos_finance_ledger_entries_fin_installment_fkey;
ALTER TABLE public.pos_finance_ledger_entries DROP COLUMN fin_installment_id;

DROP INDEX public.commission_payouts_fin_installment_key;
ALTER TABLE public.commission_payouts DROP CONSTRAINT commission_payouts_payable_ref_check;
ALTER TABLE public.commission_payouts DROP CONSTRAINT commission_payouts_fin_installment_fkey;
ALTER TABLE public.commission_payouts DROP COLUMN fin_installment_id;

SET LOCAL search_path TO DEFAULT;
