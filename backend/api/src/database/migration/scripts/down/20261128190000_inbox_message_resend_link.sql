-- Desfaz a 20261128190000_inbox_message_resend_link.sql (F0-D8d, reenvio manual no máximo uma vez).
-- NÃO é aplicado pelo motor (o motor só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa
-- transação, como dz23_migrator:
--   BEGIN; \i down/20261128190000_inbox_message_resend_link.sql  COMMIT;
-- Depois apague a linha 20261128190000_inbox_message_resend_link.sql de schema_migrations.
-- Escrito na F3-DOWNS (docs/database/plano-downs-f0.md); provado no ciclo up → down → up de
-- backend/tests/migration-cycle.integration.test.ts.
--
-- Tira inbox_messages.resend_of_message_id com o CHECK, a FK e o índice único do reenvio.
--
-- RECUSA (não muda nada) quando:
--   - alguma mensagem é reenvio de outra (resend_of_message_id gravado): o vínculo sumiria e o mesmo
--     original poderia ser reenviado de novo.
-- O que se perde: nada de dado (recusa antes).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f0d8d_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F0_DOWN_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f0d8d_down_role$;

LOCK TABLE public.inbox_messages IN ACCESS EXCLUSIVE MODE;
ALTER TABLE public.inbox_messages NO FORCE ROW LEVEL SECURITY;
SELECT pg_catalog.set_config('row_security', 'off', true);

DO $f0d8d_down_empty$
BEGIN
  IF EXISTS (SELECT 1 FROM public.inbox_messages WHERE resend_of_message_id IS NOT NULL) THEN
    RAISE EXCEPTION 'DZ23_F0_DOWN_HAS_ROWS:vínculo de reenvio'
      USING HINT = 'Há mensagens reenviadas com vínculo à original; exporte o vínculo antes de desfazer.';
  END IF;
END
$f0d8d_down_empty$;

SET LOCAL row_security TO DEFAULT;
ALTER TABLE public.inbox_messages FORCE ROW LEVEL SECURITY;

DROP INDEX public.uq_inbox_messages_resend_of;
ALTER TABLE public.inbox_messages DROP CONSTRAINT inbox_messages_resend_of_fkey;
ALTER TABLE public.inbox_messages DROP CONSTRAINT inbox_messages_resend_of_shape;
ALTER TABLE public.inbox_messages DROP COLUMN resend_of_message_id;

SET LOCAL search_path TO DEFAULT;
