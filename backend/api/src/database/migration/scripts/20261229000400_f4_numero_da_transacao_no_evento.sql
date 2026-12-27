-- Migração para a frente, na transação do motor. Não altera dado.
--
-- public.accounting_events: quem grava um evento já tem número de transação quando recebe o `seq`.
--   O número nasce na primeira escrita e o `seq` da coluna IDENTITY é calculado antes de a linha ser gravada. O gatilho roda antes de o
--   comando começar, então a ordem é sempre número → `seq`, para qualquer gravador. É a premissa do limite seguro dos cursores
--   (api/src/accounting-events/event-cursor.ts): a transação de quem recebeu um `seq` está sempre no retrato do banco.
-- Função SECURITY INVOKER, dono dz23_migrator, search_path = pg_catalog, sem EXECUTE para PUBLIC. Nenhum privilégio novo.
--
-- lock_timeout curto: CREATE TRIGGER pede trava que espera as gravações em curso; com fila, falha rápido.
-- Reversão manual: scripts/down/20261229000400_f4_numero_da_transacao_no_evento.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $writer_xid_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_EVENT_WRITER_XID_MIGRATION_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$writer_xid_role$;

CREATE FUNCTION dz23_private.accounting_event_writer_xid() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $writer$
BEGIN
  PERFORM pg_catalog.pg_current_xact_id();
  RETURN NULL;
END;
$writer$;
ALTER FUNCTION dz23_private.accounting_event_writer_xid() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.accounting_event_writer_xid() FROM PUBLIC;
CREATE TRIGGER trg_accounting_events_writer_xid BEFORE INSERT ON public.accounting_events FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.accounting_event_writer_xid();

DO $writer_xid_final$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger AS t
      JOIN pg_catalog.pg_proc AS p ON p.oid = t.tgfoid
     WHERE t.tgrelid = 'public.accounting_events'::pg_catalog.regclass AND t.tgname = 'trg_accounting_events_writer_xid'
       -- BEFORE (2) + INSERT (4), sem ROW (1).
       AND t.tgtype = 6 AND t.tgenabled = 'O' AND NOT p.prosecdef
       AND p.oid = 'dz23_private.accounting_event_writer_xid()'::pg_catalog.regprocedure
       AND pg_catalog.pg_get_userbyid(p.proowner) = 'dz23_migrator'
  ) OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc AS p, pg_catalog.aclexplode(p.proacl) AS a
     WHERE p.oid = 'dz23_private.accounting_event_writer_xid()'::pg_catalog.regprocedure AND a.grantee = 0
  ) THEN
    RAISE EXCEPTION 'DZ23_F4_EVENT_WRITER_XID_FINAL_CHECK' USING HINT = 'O gatilho do número da transação não ficou como esperado.';
  END IF;
END
$writer_xid_final$;

SET LOCAL search_path TO DEFAULT;