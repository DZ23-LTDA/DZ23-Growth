-- Desfaz a 20261229000970_f3_estorno_em_processamento.sql. NÃO é aplicado pelo motor; rode à mão, numa transação, como dz23_migrator, depois de voltar o
-- código, e apague a linha dela de schema_migrations. Recusa enquanto houver estorno de cobrança desconhecida guardado: é o único registro dele. Nesse
-- caso volte só o código: a versão anterior funciona com esta migração aplicada.
SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3_estorno_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_ESTORNO_EM_PROCESSAMENTO_DOWN_ROLE:%', CURRENT_USER USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f3_estorno_role$;

LOCK TABLE public.provider_unknown_refunds, public.fin_refund_notices IN SHARE ROW EXCLUSIVE MODE;
DO $f3_estorno_down$
BEGIN
  IF EXISTS (SELECT 1 FROM public.provider_unknown_refunds) THEN
    RAISE EXCEPTION 'DZ23_F3_ESTORNO_EM_PROCESSAMENTO_DOWN_HAS_ROWS' USING HINT = 'Volte só o código; a versão anterior funciona com esta migração aplicada.';
  END IF;
END
$f3_estorno_down$;

DROP FUNCTION dz23_private.close_unknown_refund(uuid, text);
DROP FUNCTION dz23_private.list_unknown_refunds(integer);
DROP FUNCTION dz23_private.keep_unknown_refund(text, text, text, bigint);
DROP TABLE public.provider_unknown_refunds;
DROP FUNCTION dz23_private.provider_unknown_refund_guard();

-- O motivo novo vira o mais próximo do antigo, também no aviso já fechado (a trava de conteúdo não cobre o motivo, mas fecha a linha registrada).
ALTER TABLE public.fin_refund_notices DISABLE TRIGGER trg_fin_refund_notices_guard;
UPDATE public.fin_refund_notices SET last_reason = 'sem_valor' WHERE last_reason = 'em_processamento';
ALTER TABLE public.fin_refund_notices ENABLE TRIGGER trg_fin_refund_notices_guard;
ALTER TABLE public.fin_refund_notices DROP CONSTRAINT fin_refund_notices_reason_check,
  ADD CONSTRAINT fin_refund_notices_reason_check CHECK ((last_reason IS NULL) OR (last_reason = ANY (ARRAY['sem_valor'::text, 'sem_resposta'::text, 'sem_credencial'::text, 'falha'::text])));

SET LOCAL search_path TO DEFAULT;
