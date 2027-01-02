-- REQ-F3-020: estorno maior que o pago e aviso encerrado por uma pessoa. Migração para a frente, na transação do motor, como dz23_migrator.
-- Não altera dado existente; a versão anterior do app continua funcionando com ela.
--
--   1. public.fin_refund_notices: novo motivo 'valor_maior_que_o_pago' (o total informado passa do que o cliente pagou; uma pessoa confere).
--   2. recheck_until: o aviso sem valor que uma pessoa encerrou continua sendo conferido no provedor até esta data. Só esse aviso volta a 'pendente',
--      e só enquanto ela estiver preenchida; qualquer outro registrado segue travado. O conteúdo do aviso continua sem mudar.
--
-- Reversão manual: scripts/down/20261229000980_f3_estorno_conferido.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3_estorno_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_ESTORNO_CONFERIDO_ROLE:%', CURRENT_USER USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f3_estorno_role$;

ALTER TABLE public.fin_refund_notices DROP CONSTRAINT fin_refund_notices_reason_check,
  ADD CONSTRAINT fin_refund_notices_reason_check CHECK ((last_reason IS NULL) OR (last_reason = ANY (ARRAY['sem_valor'::text, 'em_processamento'::text,
    'valor_maior_que_o_pago'::text, 'sem_resposta'::text, 'sem_credencial'::text, 'falha'::text]))),
  ADD COLUMN recheck_until timestamp with time zone,
  ADD CONSTRAINT fin_refund_notices_recheck_check CHECK ((recheck_until IS NULL) OR (total_unknown AND (status = 'registrado'::text)));
COMMENT ON COLUMN public.fin_refund_notices.recheck_until IS
  'REQ-F3-020: aviso sem valor encerrado por uma pessoa; até esta data o provedor ainda é perguntado, em next_attempt_at. Vazio = não pergunta.';
CREATE INDEX fin_refund_notices_recheck_idx ON public.fin_refund_notices USING btree (tenant_id, company_id, next_attempt_at) WHERE (recheck_until IS NOT NULL);
GRANT UPDATE (recheck_until) ON TABLE public.fin_refund_notices TO dz23_app;

CREATE OR REPLACE FUNCTION dz23_private.fin_refund_notice_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF TG_OP = 'DELETE' OR (OLD.status <> 'pendente' AND (OLD.recheck_until IS NULL OR NEW.recheck_until <> OLD.recheck_until
       OR (NEW.status = 'registrado' AND (NEW.applied_at, NEW.last_reason, NEW.attempts) IS DISTINCT FROM (OLD.applied_at, OLD.last_reason, OLD.attempts))))
     OR (NEW.id, NEW.tenant_id, NEW.company_id, NEW.charge_id, NEW.provider, NEW.provider_charge_id, NEW.event_id, NEW.payload_sha256)
        IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.charge_id, OLD.provider, OLD.provider_charge_id, OLD.event_id, OLD.payload_sha256)
     OR (NEW.refund_total_cents, NEW.total_unknown, NEW.fee_refunded_cents, NEW.occurred_at, NEW.occurred_on, NEW.received_at, NEW.created_by)
        IS DISTINCT FROM (OLD.refund_total_cents, OLD.total_unknown, OLD.fee_refunded_cents, OLD.occurred_at, OLD.occurred_on, OLD.received_at, OLD.created_by) THEN
    RAISE EXCEPTION 'FIN_REFUND_NOTICE_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_FIN_REFUND_NOTICE_IMMUTABLE',
      DETAIL = 'Aviso de estorno não é apagado e não muda de conteúdo. Registrado, só volta a pendente o que uma pessoa encerrou e ainda é conferido no provedor.';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;

SET LOCAL search_path TO DEFAULT;
