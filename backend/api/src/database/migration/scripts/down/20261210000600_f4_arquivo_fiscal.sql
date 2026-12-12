-- Desfaz a 20261210000600_f4_arquivo_fiscal.sql (F4-G1). NÃO é aplicado pelo motor (o motor só lê os .sql da pasta
-- scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261210000600_f4_arquivo_fiscal.sql  COMMIT;
-- Depois apague a linha 20261210000600_f4_arquivo_fiscal.sql de schema_migrations e volte o código
-- (backend/api/src/fiscal/archive, plugins/fiscal-files.ts, o fragmento f4-arquivos-fiscais e a recusa em
-- documents/document.service.ts).
--
-- RECUSA (DZ23_F4_ARQUIVO_FISCAL_DOWN_HAS_ROWS) enquanto houver arquivo fiscal guardado: é prova fiscal sob guarda legal
-- (classe nota_fiscal) e a up não refaz as linhas. Os objetos no armazenamento nunca são apagados por aqui.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4g1_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_ARQUIVO_FISCAL_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f4g1_down_role$;

-- O migrador tem a política *_migrator (USING true): a contagem vê todas as empresas.
DO $f4g1_down_data$
DECLARE
  v_rows bigint;
BEGIN
  SELECT pg_catalog.count(*) INTO v_rows FROM public.fiscal_document_files;
  IF v_rows > 0 THEN
    RAISE EXCEPTION 'DZ23_F4_ARQUIVO_FISCAL_DOWN_HAS_ROWS:%', v_rows
      USING HINT = 'Há arquivo fiscal guardado (prova sob guarda legal); o down apagaria o vínculo. Nada foi desfeito.';
  END IF;
END
$f4g1_down_data$;

DROP TABLE public.fiscal_document_files;
DROP FUNCTION dz23_private.f4_fiscal_file_stamp();
ALTER TABLE public.fiscal_document_events DROP CONSTRAINT fiscal_document_events_document_event_key;

SET LOCAL search_path TO DEFAULT;
