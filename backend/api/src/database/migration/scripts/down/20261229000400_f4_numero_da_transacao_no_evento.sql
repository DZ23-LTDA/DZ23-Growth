-- Reversão manual da 20261229000400 (não roda no motor). Sem dado a perder: remove só o gatilho e a função.
-- Antes: volte o código dos consumidores do log contábil para a versão anterior; o limite seguro atual depende deste gatilho.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $writer_xid_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_EVENT_WRITER_XID_DOWN_ROLE:%', CURRENT_USER;
  END IF;
END
$writer_xid_down$;

DROP TRIGGER trg_accounting_events_writer_xid ON public.accounting_events;
DROP FUNCTION dz23_private.accounting_event_writer_xid();

SET LOCAL search_path TO DEFAULT;