-- Desfaz a 20261202000200_f2_sequencias_documentos.sql (F2-A3). NÃO é aplicado pelo motor (o motor
-- só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261202000200_f2_sequencias_documentos.sql  COMMIT;
-- Depois apague a linha 20261202000200_f2_sequencias_documentos.sql de schema_migrations.
--
-- Só desfaz com a tabela VAZIA: com qualquer numeração emitida, recusa
-- (DZ23_DOCUMENT_SEQUENCES_NOT_EMPTY) e nada muda — recriar a tabela recomeçaria do 1 e repetiria
-- número de documento já emitido. DROP TABLE leva junto políticas e gatilho; a função sai depois.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_sequencias_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_SEQUENCIAS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.document_sequences) THEN
    RAISE EXCEPTION 'DZ23_DOCUMENT_SEQUENCES_NOT_EMPTY'
      USING HINT = 'Há numeração emitida; desfazer recomeçaria do 1 e repetiria número de documento.';
  END IF;
END
$f2_sequencias_down$;

DROP TABLE public.document_sequences;
DROP FUNCTION dz23_private.document_sequences_guard();

SET LOCAL search_path TO DEFAULT;
