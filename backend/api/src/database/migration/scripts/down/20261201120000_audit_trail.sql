-- Desfaz a 20261201120000_audit_trail.sql (F1-D1). NÃO é aplicado pelo motor (o motor só lê
-- os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261201120000_audit_trail.sql  COMMIT;
-- Depois apague a linha 20261201120000_audit_trail.sql de schema_migrations.
--
-- Retenção legal: só desfaz com a trilha VAZIA. Com qualquer evento gravado, recusa
-- (DZ23_AUDIT_TRAIL_NOT_EMPTY) e nada muda; apagar a trilha exige decisão registrada.
-- DROP TABLE leva junto índices, políticas e gatilhos da tabela; a função própria sai depois.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $audit_trail_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_AUDIT_TRAIL_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.audit_trail) THEN
    RAISE EXCEPTION 'DZ23_AUDIT_TRAIL_NOT_EMPTY'
      USING HINT = 'A trilha de auditoria tem eventos (retenção legal); não desfaça sem decisão registrada.';
  END IF;
END
$audit_trail_down_role$;

DROP TABLE public.audit_trail;
DROP FUNCTION dz23_private.reject_audit_trail_mutation();

SET LOCAL search_path TO DEFAULT;
