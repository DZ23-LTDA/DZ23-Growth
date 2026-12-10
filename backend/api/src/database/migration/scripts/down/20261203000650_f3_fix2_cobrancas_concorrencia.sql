-- Desfaz a 20261203000650_f3_fix2_cobrancas_concorrencia.sql (F3-FIX2). NÃO é aplicado pelo motor (o
-- motor só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261203000650_f3_fix2_cobrancas_concorrencia.sql  COMMIT;
-- Depois apague a linha 20261203000650_f3_fix2_cobrancas_concorrencia.sql de schema_migrations e volte o
-- código (payments/charges: reserva atômica; integrations/webhook-events: aviso preso). Sem a coluna
-- sending_at, o código da FIX2 falha ao ler fin_charges: volte os dois juntos.
--
-- Perde: a marca "em envio" das reconsultas em andamento e a data da última tentativa dos avisos
-- reabertos (as linhas continuam). Volta o corpo da 000500 da gravação do aviso e da guarda.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3fix2_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_FIX2_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f3fix2_down_role$;

DROP INDEX public.fin_bank_connections_connect_nonce_key;
DROP INDEX public.fin_charges_one_open_attempt_per_installment;
ALTER TABLE public.fin_charges DROP COLUMN sending_at;

-- Corpo da 000500 (sem last_attempt_at): CREATE OR REPLACE mantém dono e privilégios.
CREATE OR REPLACE FUNCTION dz23_private.record_provider_webhook_event(p_provider text, p_event_id text, p_sha256 text) RETURNS boolean
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog
AS $record$
BEGIN
  IF p_provider IS NULL OR p_provider !~ '^[a-z0-9_]{2,40}$'
     OR p_event_id IS NULL OR pg_catalog.char_length(p_event_id) NOT BETWEEN 1 AND 255 OR p_event_id ~ '[[:cntrl:]]'
     OR p_sha256 IS NULL OR p_sha256 !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'DZ23_PROVIDER_WEBHOOK_EVENT_INVALID' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.provider_webhook_events (provider, event_id, payload_sha256)
  VALUES (p_provider, p_event_id, p_sha256)
  ON CONFLICT (provider, event_id) DO NOTHING;
  IF FOUND THEN
    RETURN true;
  END IF;
  UPDATE public.provider_webhook_events AS event
     SET status = 'recebido', error_code = NULL, processed_at = NULL, attempts = event.attempts + 1
   WHERE event.provider = p_provider AND event.event_id = p_event_id
     AND event.status = 'falhou'
     AND event.payload_sha256 = p_sha256
     AND event.attempts < 1000;
  RETURN FOUND;
END;
$record$;

CREATE OR REPLACE FUNCTION dz23_private.provider_webhook_event_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'PROVIDER_WEBHOOK_EVENT_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_PROVIDER_WEBHOOK_EVENT_IMMUTABLE',
      DETAIL = 'Evento de aviso é evidência: não é apagado.';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.provider IS DISTINCT FROM OLD.provider
     OR NEW.event_id IS DISTINCT FROM OLD.event_id
     OR NEW.received_at IS DISTINCT FROM OLD.received_at
     OR NEW.payload_sha256 IS DISTINCT FROM OLD.payload_sha256
     OR (OLD.tenant_id IS NOT NULL AND (NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id))
     OR NOT ((OLD.status = 'recebido' AND NEW.status <> 'recebido') OR (OLD.status = 'falhou' AND NEW.status = 'recebido')) THEN
    RAISE EXCEPTION 'PROVIDER_WEBHOOK_EVENT_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_PROVIDER_WEBHOOK_EVENT_IMMUTABLE',
      DETAIL = 'Evento de aviso só muda a situação (recebido → processado/ignorado/falhou; falhou → recebido).';
  END IF;
  RETURN NEW;
END;
$guard$;

ALTER TABLE public.provider_webhook_events DROP COLUMN last_attempt_at;

SET LOCAL search_path TO DEFAULT;
