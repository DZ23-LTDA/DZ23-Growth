-- Desfaz a 20261203000500_f3_conexoes_e_webhooks.sql (F3-D3). NÃO é aplicado pelo motor (o motor só lê os
-- .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261203000500_f3_conexoes_e_webhooks.sql  COMMIT;
-- Depois apague a linha 20261203000500_f3_conexoes_e_webhooks.sql de schema_migrations e volte o código
-- (backend/api/src/banking/connections, integrations/webhook-events, plugins banking-connections e
-- open-finance-webhook, e as ligações no app.ts, finance-jobs.ts e integrations/health/index.ts).
-- Sem dz23_private.finance_worker_companies() o worker do financeiro falha fechado
-- (FINANCE_WORKER_COMPANIES_SOURCE_MISSING) até rodar com --tenant e --company.
--
-- ATENÇÃO: apaga TODAS as conexões de Open Finance, as ligações de contas e os eventos de aviso de todas
-- as empresas, e a marca de provável duplicata do extrato. As linhas de extrato que vieram do Open
-- Finance ficam (só perdem o vínculo com a conexão). A guarda do extrato volta à versão da D1.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3d3_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_CONEXOES_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f3d3_down_role$;

ALTER TABLE public.fin_bank_transactions DROP CONSTRAINT fin_bank_transactions_connection_account_fkey;
ALTER TABLE public.fin_bank_transactions DROP CONSTRAINT fin_bank_transactions_connection_fkey;
DROP INDEX public.fin_bank_transactions_connection_idx;
DROP INDEX public.fin_bank_transactions_duplicate_key;
ALTER TABLE public.fin_bank_transactions DROP CONSTRAINT fin_bank_transactions_duplicate_check;
ALTER TABLE public.fin_bank_transactions DROP CONSTRAINT fin_bank_transactions_duplicate_fkey;
ALTER TABLE public.fin_bank_transactions DROP CONSTRAINT fin_bank_transactions_account_id_key;

-- Guarda do extrato: volta à versão da D1 (sem duplicate_of), antes de apagar a coluna.
CREATE OR REPLACE FUNCTION dz23_private.fin_bank_transaction_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status IS DISTINCT FROM 'pendente' THEN
      RAISE EXCEPTION 'BANK_TRANSACTION_STATUS_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_BANK_TRANSACTION_STATUS_INVALID',
        DETAIL = 'Lançamento do extrato nasce pendente; a conciliação muda depois.';
    END IF;
  ELSE
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
       OR NEW.company_id IS DISTINCT FROM OLD.company_id
       OR NEW.bank_account_id IS DISTINCT FROM OLD.bank_account_id
       OR NEW.import_id IS DISTINCT FROM OLD.import_id
       OR NEW.connection_id IS DISTINCT FROM OLD.connection_id
       OR NEW.posted_on IS DISTINCT FROM OLD.posted_on
       OR NEW.amount_cents IS DISTINCT FROM OLD.amount_cents
       OR NEW.fitid IS DISTINCT FROM OLD.fitid
       OR NEW.check_number IS DISTINCT FROM OLD.check_number
       OR NEW.provider_tx_id IS DISTINCT FROM OLD.provider_tx_id
       OR NEW.dedupe_key IS DISTINCT FROM OLD.dedupe_key
       OR NEW.balance_after_cents IS DISTINCT FROM OLD.balance_after_cents
       OR NEW.retention_until IS DISTINCT FROM OLD.retention_until
       OR NEW.created_at IS DISTINCT FROM OLD.created_at
       OR NEW.created_by IS DISTINCT FROM OLD.created_by
       OR ((NEW.description IS DISTINCT FROM OLD.description
            OR NEW.counterparty_name IS DISTINCT FROM OLD.counterparty_name
            OR NEW.counterparty_document IS DISTINCT FROM OLD.counterparty_document)
           AND CURRENT_USER <> 'dz23_migrator') THEN
      RAISE EXCEPTION 'BANK_TRANSACTION_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_BANK_TRANSACTION_IMMUTABLE',
        DETAIL = 'Lançamento do extrato não muda: só a situação (pendente, conciliada, ignorada).';
    END IF;
    NEW.updated_at := pg_catalog.now();
  END IF;
  NEW.search_text := dz23_private.search_normalize(pg_catalog.concat_ws(' ', NEW.description, NEW.counterparty_name));
  RETURN NEW;
END;
$guard$;
ALTER TABLE public.fin_bank_transactions DROP COLUMN duplicate_of;

DROP FUNCTION dz23_private.finance_worker_companies();
DROP FUNCTION dz23_private.f3_open_finance_webhook_targets(text, text, text);
DROP FUNCTION dz23_private.finish_provider_webhook_event(text, text, text, text);
DROP FUNCTION dz23_private.record_provider_webhook_event(text, text, text);
DROP TABLE public.fin_bank_connection_accounts;
DROP TABLE public.fin_bank_connections;
DROP TABLE public.provider_webhook_events;
DROP FUNCTION dz23_private.fin_bank_connection_account_guard();
DROP FUNCTION dz23_private.fin_bank_connection_guard();
DROP FUNCTION dz23_private.provider_webhook_event_guard();

SET LOCAL search_path TO DEFAULT;
