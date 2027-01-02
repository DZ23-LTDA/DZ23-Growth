-- Desfaz a 20261229000980_f3_estorno_conferido.sql. NÃO é aplicado pelo motor; rode à mão, numa transação, como dz23_migrator, depois de voltar o código, e apague a linha dela de
-- schema_migrations. Recusa enquanto houver aviso aberto com valor maior que o pago: a versão anterior o registraria sem uma pessoa. Os avisos
-- encerrados por uma pessoa deixam de ser conferidos no provedor. Com a recusa, volte só o código depois de encerrar esses avisos na tela.
SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3_estorno_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_ESTORNO_CONFERIDO_DOWN_ROLE:%', CURRENT_USER USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f3_estorno_role$;

LOCK TABLE public.fin_refund_notices IN SHARE ROW EXCLUSIVE MODE;
DO $f3_estorno_down$
BEGIN
  IF EXISTS (SELECT 1 FROM public.fin_refund_notices WHERE status = 'pendente' AND last_reason = 'valor_maior_que_o_pago') THEN
    RAISE EXCEPTION 'DZ23_F3_ESTORNO_CONFERIDO_DOWN_HAS_ROWS' USING HINT = 'Encerre em Cobranças os avisos com valor maior que o pago.';
  END IF;
END
$f3_estorno_down$;

CREATE OR REPLACE FUNCTION dz23_private.fin_refund_notice_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF TG_OP = 'DELETE' OR OLD.status <> 'pendente'
     OR (NEW.id, NEW.tenant_id, NEW.company_id, NEW.charge_id, NEW.provider, NEW.provider_charge_id, NEW.event_id, NEW.payload_sha256)
        IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.charge_id, OLD.provider, OLD.provider_charge_id, OLD.event_id, OLD.payload_sha256)
     OR (NEW.refund_total_cents, NEW.total_unknown, NEW.fee_refunded_cents, NEW.occurred_at, NEW.occurred_on, NEW.received_at, NEW.created_by)
        IS DISTINCT FROM (OLD.refund_total_cents, OLD.total_unknown, OLD.fee_refunded_cents, OLD.occurred_at, OLD.occurred_on, OLD.received_at, OLD.created_by) THEN
    RAISE EXCEPTION 'FIN_REFUND_NOTICE_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_FIN_REFUND_NOTICE_IMMUTABLE',
      DETAIL = 'Aviso de estorno não é apagado, não muda de conteúdo e só passa de pendente para registrado, uma vez.';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;

-- O motivo novo vira o mais próximo do antigo, também no aviso já fechado.
ALTER TABLE public.fin_refund_notices DISABLE TRIGGER trg_fin_refund_notices_guard;
UPDATE public.fin_refund_notices SET last_reason = 'falha' WHERE last_reason = 'valor_maior_que_o_pago';
ALTER TABLE public.fin_refund_notices ENABLE TRIGGER trg_fin_refund_notices_guard;
DROP INDEX public.fin_refund_notices_recheck_idx;
ALTER TABLE public.fin_refund_notices DROP CONSTRAINT fin_refund_notices_recheck_check, DROP COLUMN recheck_until,
  DROP CONSTRAINT fin_refund_notices_reason_check,
  ADD CONSTRAINT fin_refund_notices_reason_check CHECK ((last_reason IS NULL)
    OR (last_reason = ANY (ARRAY['sem_valor'::text, 'em_processamento'::text, 'sem_resposta'::text, 'sem_credencial'::text, 'falha'::text])));

SET LOCAL search_path TO DEFAULT;
