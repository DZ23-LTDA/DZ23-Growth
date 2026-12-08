-- Desfaz a 20261203001750_f3_fix4_reconsulta_lotes_dda_entrega.sql (F3-FIX4). NÃO é aplicado pelo motor (o motor só
-- lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261203001750_f3_fix4_reconsulta_lotes_dda_entrega.sql  COMMIT;
-- Depois apague a linha 20261203001750_f3_fix4_reconsulta_lotes_dda_entrega.sql de schema_migrations e volte o código
-- da FIX4 (payments/webhooks/payment-recheck.job.ts e a reconsulta no webhook, dunning/delivery-receipts.ts,
-- plugins/dunning-delivery.ts, a chamada de f3_anonymize_party_dda na anonimização e as junções).
--
-- RECUSA (não apaga nada) quando:
--   - há reconsulta de pagamento ABERTA (aviso "pago" esperando a confirmação do provedor);
--   - há guarda legal do DDA gravada (fonte fin_dda_boleto ou retention_until preenchido) — guarda não se apaga;
--   - há situação de entrega gravada numa mensagem da régua (o down apagaria o histórico de entrega).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3fix4_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_FIX4_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  PERFORM 1 FROM public.fin_charge_payment_rechecks WHERE resolved_at IS NULL LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'DZ23_F3_FIX4_DOWN_HAS_ROWS:reconsulta de pagamento aberta'
      USING HINT = 'Espere a rotina cobranca-reconsulta-pagamento resolver as reconsultas abertas (ou confira no provedor) antes de desfazer.';
  END IF;
  PERFORM 1 FROM public.privacy_retention_records WHERE source = 'fin_dda_boleto' LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'DZ23_F3_FIX4_DOWN_HAS_ROWS:guarda do DDA'
      USING HINT = 'Há guarda legal do DDA gravada; ela não pode ser apagada para reverter.';
  END IF;
  PERFORM 1 FROM public.fin_dda_boletos WHERE retention_until IS NOT NULL LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'DZ23_F3_FIX4_DOWN_HAS_ROWS:guarda do DDA'
      USING HINT = 'Há boleto do DDA com guarda legal (retention_until); ela não pode ser apagada para reverter.';
  END IF;
  PERFORM 1 FROM public.fin_dunning_messages WHERE delivery_status IS NOT NULL LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'DZ23_F3_FIX4_DOWN_HAS_ROWS:entrega da régua'
      USING HINT = 'Há situação de entrega gravada nas mensagens da régua; exporte antes de desfazer.';
  END IF;
END
$f3fix4_down$;

-- 4. Régua: a guarda volta à da 001600; a função de escopo e as colunas saem.
REVOKE UPDATE (delivery_status, delivered_at) ON TABLE public.fin_dunning_messages FROM dz23_app;
DROP FUNCTION dz23_private.fin_dunning_message_scope(text, text);
CREATE OR REPLACE FUNCTION dz23_private.fin_dunning_message_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status IS DISTINCT FROM 'agendada' OR NEW.attempts <> 0 OR NEW.sent_at IS NOT NULL OR NEW.provider_message_id IS NOT NULL
       OR NEW.dispatch_id IS NOT NULL OR NEW.body_sha256 IS NOT NULL THEN
      RAISE EXCEPTION 'DUNNING_MESSAGE_STATUS_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_DUNNING_MESSAGE_STATUS_INVALID',
        DETAIL = 'A mensagem da régua nasce agendada, sem envio.';
    END IF;
    NEW.updated_at := NEW.created_at;
    RETURN NEW;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.installment_id IS DISTINCT FROM OLD.installment_id OR NEW.step_id IS DISTINCT FROM OLD.step_id OR NEW.party_id IS DISTINCT FROM OLD.party_id
     OR NEW.channel IS DISTINCT FROM OLD.channel OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'DUNNING_KEY_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_DUNNING_KEY_IMMUTABLE',
      DETAIL = 'Parcela, passo, cliente e canal da mensagem não mudam.';
  END IF;
  IF OLD.status = ANY (ARRAY['enviada', 'cancelada', 'pulada']) THEN
    RAISE EXCEPTION 'DUNNING_MESSAGE_FINAL' USING ERRCODE = '23514', HINT = 'DZ23_DUNNING_MESSAGE_FINAL',
      DETAIL = 'Mensagem enviada, cancelada ou pulada não muda mais.';
  END IF;
  IF NEW.attempts < OLD.attempts THEN
    RAISE EXCEPTION 'DUNNING_MESSAGE_ATTEMPTS' USING ERRCODE = '23514', HINT = 'DZ23_DUNNING_MESSAGE_ATTEMPTS', DETAIL = 'Tentativas só sobem.';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.fin_dunning_message_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_dunning_message_guard() FROM PUBLIC;
ALTER TABLE public.fin_dunning_messages DROP CONSTRAINT fin_dunning_messages_delivery_check;
ALTER TABLE public.fin_dunning_messages DROP COLUMN delivered_at;
ALTER TABLE public.fin_dunning_messages DROP COLUMN delivery_status;

-- 3. DDA: a guarda volta sem a condição; a anonimização e a guarda da LGPD do DDA saem.
DROP FUNCTION dz23_private.f3_anonymize_party_dda(text, text, uuid, text, text);
DROP TRIGGER trg_fin_dda_boletos_privacy_redaction ON public.fin_dda_boletos;
DROP TRIGGER trg_fin_dda_boletos_guard ON public.fin_dda_boletos;
CREATE TRIGGER trg_fin_dda_boletos_guard BEFORE INSERT OR UPDATE ON public.fin_dda_boletos FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_dda_boleto_guard();
DROP FUNCTION dz23_private.f3_privacy_dda_redaction_guard();
ALTER TABLE public.privacy_retention_records DROP CONSTRAINT privacy_retention_records_source_check,
  ADD CONSTRAINT privacy_retention_records_source_check CHECK (source IN ('sales_document', 'receivable', 'sales_contract', 'fin_document', 'fin_bank_transaction', 'fin_pix_mandate'));
ALTER TABLE public.fin_dda_boletos DROP COLUMN retention_until;

-- 2. Lotes: a baixa manual volta a não olhar o lote.
DROP TRIGGER trg_fin_settlements_payment_batch_guard ON public.fin_settlements;
DROP FUNCTION dz23_private.f3_settlement_payment_batch_guard();

-- 1. Reconsulta (só resolvidas, conferido acima).
DROP TABLE public.fin_charge_payment_rechecks;
DROP FUNCTION dz23_private.fin_charge_payment_recheck_touch();

SET LOCAL search_path TO DEFAULT;
