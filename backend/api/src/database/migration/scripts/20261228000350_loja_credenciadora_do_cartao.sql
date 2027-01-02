-- FISCAL-LOJA (F1): o CNPJ da credenciadora que autorizou a cobrança no cartão. A nota só diz que o pagamento veio integrado (grupo YA, tpIntegra 1)
-- com esse CNPJ e o código da autorização. O provedor ligado ao DZ23 informa os dois na aprovação; sem o CNPJ, a nota segue como não integrado.
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Coluna nova, vazia nas linhas que já existem: a versão anterior do
-- programa não a lê nem grava. Gravada uma vez, como o resto do resultado da maquininha.
-- Reversão manual: scripts/down/20261228000350_loja_credenciadora_do_cartao.sql.
SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $credenciadora_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_LOJA_CREDENCIADORA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.pos_card_transactions') IS NULL THEN
    RAISE EXCEPTION 'DZ23_LOJA_CREDENCIADORA_DEPENDENCY_MISSING';
  END IF;
END
$credenciadora_role$;

ALTER TABLE public.pos_card_transactions
    ADD COLUMN acquirer_cnpj text,
    ADD CONSTRAINT pos_card_transactions_acquirer_cnpj_check CHECK (acquirer_cnpj IS NULL OR acquirer_cnpj ~ '^[0-9A-Z]{12}[0-9]{2}$'::text);
COMMENT ON COLUMN public.pos_card_transactions.acquirer_cnpj IS 'FISCAL-LOJA (F1): CNPJ da credenciadora que autorizou (NF-e/NFC-e, YA05). Vazio = o provedor não informou.';
GRANT UPDATE (acquirer_cnpj) ON TABLE public.pos_card_transactions TO dz23_app;

CREATE FUNCTION dz23_private.pos_card_transactions_acquirer_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  RAISE EXCEPTION 'POS_TEF_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_POS_TEF_IMMUTABLE',
    DETAIL = 'Dados do pedido e o resultado gravado da maquininha não mudam.';
END;
$guard$;
ALTER FUNCTION dz23_private.pos_card_transactions_acquirer_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.pos_card_transactions_acquirer_guard() FROM PUBLIC;
-- Entra só na aprovação e não muda mais.
CREATE TRIGGER trg_pos_card_transactions_acquirer BEFORE UPDATE ON public.pos_card_transactions
  FOR EACH ROW WHEN (NEW.acquirer_cnpj IS DISTINCT FROM OLD.acquirer_cnpj AND (OLD.acquirer_cnpj IS NOT NULL OR OLD.status = 'aprovada' OR NEW.status <> 'aprovada'))
  EXECUTE FUNCTION dz23_private.pos_card_transactions_acquirer_guard();

DO $credenciadora_check$
DECLARE
  v_table constant pg_catalog.regclass := 'public.pos_card_transactions'::pg_catalog.regclass;
BEGIN
  IF NOT pg_catalog.has_column_privilege('dz23_app', v_table, 'acquirer_cnpj', 'UPDATE')
     OR NOT pg_catalog.has_column_privilege('dz23_app', v_table, 'acquirer_cnpj', 'SELECT')
     OR pg_catalog.has_column_privilege('dz23_app', v_table, 'amount_cents', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_LOJA_CREDENCIADORA_CHECK:%', 'privilégio';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid = v_table AND tgname = 'trg_pos_card_transactions_acquirer' AND tgenabled = 'O') THEN
    RAISE EXCEPTION 'DZ23_LOJA_CREDENCIADORA_CHECK:%', 'gatilho';
  END IF;
END
$credenciadora_check$;

SET LOCAL search_path TO DEFAULT;
