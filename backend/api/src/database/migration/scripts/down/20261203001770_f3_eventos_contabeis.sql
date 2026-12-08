-- Desfaz a 20261203001770_f3_eventos_contabeis.sql (F3-AE). NÃO é aplicado pelo motor (o motor só lê os .sql da
-- pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261203001770_f3_eventos_contabeis.sql  COMMIT;
-- Depois apague a linha 20261203001770_f3_eventos_contabeis.sql de schema_migrations e volte o código da F3-AE
-- (backend/api/src/accounting-events/, as chamadas de evento no razão, na conciliação, nos webhooks de
-- pagamento, nos lotes, no DDA, nas recorrências, nos títulos e nas contas, e as junções).
--
-- RECUSA (não apaga nada) quando há evento contábil gravado ou cursor de consumidor: o log é só inserção e é a
-- fonte da contabilidade (F8) e do fiscal (F4). Em ambiente com dado real a correção é para a frente (evento novo
-- de correção), nunca apagar evento. Em banco descartável vazio, down → up de novo (teste de ciclo).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3ae_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_EVENTOS_CONTABEIS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  PERFORM 1 FROM public.accounting_events LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'DZ23_F3_EVENTOS_CONTABEIS_DOWN_NOT_EMPTY:accounting_events'
      USING HINT = 'Há evento contábil gravado: o log é só inserção e não se apaga para reverter. Corrija para a frente.';
  END IF;
  PERFORM 1 FROM public.accounting_event_cursors LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'DZ23_F3_EVENTOS_CONTABEIS_DOWN_NOT_EMPTY:accounting_event_cursors'
      USING HINT = 'Há cursor de consumidor gravado (F4/F8 já leem o log); não se apaga para reverter.';
  END IF;
END
$f3ae_down$;

DROP FUNCTION dz23_private.f3_accounting_events_backfill(text, text);
DROP FUNCTION dz23_private.accounting_entry_role(text, bigint, text);
DROP TABLE public.accounting_event_cursors;
DROP TABLE public.accounting_events;
DROP FUNCTION dz23_private.accounting_event_cursor_guard();
DROP FUNCTION dz23_private.accounting_event_check();

SET LOCAL search_path TO DEFAULT;
