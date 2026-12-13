-- Desfaz a 20261210000750_f4_documentos_recebidos.sql (F4-F1). NÃO é aplicado pelo motor (o motor só lê os .sql da pasta
-- scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261210000750_f4_documentos_recebidos.sql  COMMIT;
-- Depois apague a linha 20261210000750_f4_documentos_recebidos.sql de schema_migrations e volte o código
-- (backend/api/src/fiscal/received, plugins/fiscal-received.ts, o fragmento f4-notas-recebidas, a porta `received` do
-- arquivo fiscal e a linha `captura-recebidas` do worker).
--
-- RECUSA (DZ23_F4_DOCUMENTOS_RECEBIDOS_DOWN_HAS_ROWS) enquanto houver nota recebida gravada ou XML recebido no arquivo
-- fiscal: a nota recebida é registro fiscal (prazo de manifestação, conta a pagar) e o XML é prova sob guarda legal; a up
-- não refaz as linhas. Os objetos no armazenamento nunca são apagados por aqui.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4f1_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_DOCUMENTOS_RECEBIDOS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f4f1_down_role$;

-- O migrador tem a política *_migrator (USING true): as contagens veem todas as empresas.
DO $f4f1_down_data$
DECLARE
  v_rows bigint;
BEGIN
  SELECT (SELECT pg_catalog.count(*) FROM public.fiscal_received_documents)
       + (SELECT pg_catalog.count(*) FROM public.fiscal_document_files AS f WHERE f.received_id IS NOT NULL)
    INTO v_rows;
  IF v_rows > 0 THEN
    RAISE EXCEPTION 'DZ23_F4_DOCUMENTOS_RECEBIDOS_DOWN_HAS_ROWS:%', v_rows
      USING HINT = 'Há nota recebida gravada (ou XML recebido sob guarda legal); o down apagaria o registro. Nada foi desfeito.';
  END IF;
END
$f4f1_down_data$;

DROP TRIGGER trg_fiscal_document_files_received_stamp ON public.fiscal_document_files;
DROP FUNCTION dz23_private.f4_fiscal_received_file_stamp();
ALTER TABLE public.fiscal_document_files DROP CONSTRAINT fiscal_document_files_received_fkey;
DROP TABLE public.fiscal_received_cursors;
DROP TABLE public.fiscal_received_documents;
DROP FUNCTION dz23_private.f4_fiscal_received_guard();

SET LOCAL search_path TO DEFAULT;
