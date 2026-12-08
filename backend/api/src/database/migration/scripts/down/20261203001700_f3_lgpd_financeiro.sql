-- Desfaz a 20261203001700_f3_lgpd_financeiro.sql (F3-H1). NÃO é aplicado pelo motor (o motor só lê os .sql
-- da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261203001700_f3_lgpd_financeiro.sql  COMMIT;
-- Depois apague a linha 20261203001700_f3_lgpd_financeiro.sql de schema_migrations.
--
-- ATENÇÃO: com guarda do financeiro já gravada (fontes fin_*) ou retention_until já preenchido, a reversão é
-- RECUSADA — apagar a guarda legal não é opção. Sem esta migração, a anonimização de quem tem financeiro
-- falha (o repositório chama a função e grava as fontes fin_*): reverta junto o código da H1.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3h1_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_LGPD_FINANCEIRO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.privacy_retention_records WHERE source IN ('fin_document', 'fin_bank_transaction', 'fin_pix_mandate'))
     OR EXISTS (SELECT 1 FROM public.fin_documents WHERE retention_until IS NOT NULL)
     OR EXISTS (SELECT 1 FROM public.fin_charges WHERE retention_until IS NOT NULL)
     OR EXISTS (SELECT 1 FROM public.fin_pix_mandates WHERE retention_until IS NOT NULL) THEN
    RAISE EXCEPTION 'DZ23_F3_LGPD_FINANCEIRO_DOWN_HAS_ROWS'
      USING HINT = 'Há guarda legal do financeiro gravada; ela não pode ser apagada para reverter.';
  END IF;
END
$f3h1_down$;

DROP FUNCTION dz23_private.f3_anonymize_party_finance(text, text, uuid, text);

DROP TRIGGER trg_fin_ledger_entries_privacy_redaction ON public.fin_ledger_entries;
DROP TRIGGER trg_fin_charges_privacy_redaction ON public.fin_charges;
DROP TRIGGER trg_fin_bank_transactions_privacy_redaction ON public.fin_bank_transactions;
DROP TRIGGER trg_fin_pix_mandates_privacy_redaction ON public.fin_pix_mandates;

-- Os gatilhos de guarda voltam como eram (sem a condição).
DROP TRIGGER trg_fin_ledger_entries_append_only ON public.fin_ledger_entries;
CREATE TRIGGER trg_fin_ledger_entries_append_only BEFORE DELETE OR UPDATE ON public.fin_ledger_entries FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_reject_mutation();
DROP TRIGGER trg_fin_charges_guard ON public.fin_charges;
CREATE TRIGGER trg_fin_charges_guard BEFORE INSERT OR UPDATE ON public.fin_charges FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_charge_guard();
DROP TRIGGER trg_fin_bank_transactions_guard ON public.fin_bank_transactions;
CREATE TRIGGER trg_fin_bank_transactions_guard BEFORE INSERT OR UPDATE ON public.fin_bank_transactions FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_bank_transaction_guard();
DROP TRIGGER trg_fin_pix_mandates_guard ON public.fin_pix_mandates;
CREATE TRIGGER trg_fin_pix_mandates_guard BEFORE INSERT OR UPDATE ON public.fin_pix_mandates FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_pix_mandate_guard();

DROP FUNCTION dz23_private.f3_privacy_finance_redaction_guard();
DROP FUNCTION dz23_private.f3_privacy_text_identifies(text, text, text);

ALTER TABLE public.privacy_retention_records DROP CONSTRAINT privacy_retention_records_source_check,
  ADD CONSTRAINT privacy_retention_records_source_check CHECK (source IN ('sales_document', 'receivable', 'sales_contract'));

-- fin_bank_transactions.retention_until é da D1 (20261203000400): fica.
ALTER TABLE public.fin_pix_mandates DROP COLUMN retention_until;
ALTER TABLE public.fin_charges DROP COLUMN retention_until;
ALTER TABLE public.fin_documents DROP COLUMN retention_until;

SET LOCAL search_path TO DEFAULT;
