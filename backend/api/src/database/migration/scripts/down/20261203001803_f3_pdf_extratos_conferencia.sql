-- Desfaz a 20261203001803_f3_pdf_extratos_conferencia.sql (F3-PDF): apaga as tabelas do rascunho do extrato em PDF
-- (fin_statement_pdf_lines e fin_statement_pdf_batches), as 2 funções de guarda (os gatilhos saem com as tabelas) e
-- devolve fin_statement_imports_source_check ao texto EXATO da 20261203000400_f3_extratos.sql (sem 'pdf').
-- NÃO é aplicado pelo motor (o motor só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como
-- dz23_migrator, no psql com cada comando na SUA linha (o \i consome a linha inteira; COMMIT na mesma linha não roda):
--   BEGIN;
--   \i down/20261203001803_f3_pdf_extratos_conferencia.sql
--   COMMIT;
-- Depois apague a linha 20261203001803_f3_pdf_extratos_conferencia.sql de schema_migrations e volte o código da F3-PDF
-- (banking/statements/pdf-statement.ts, statement-pdf.*, a rotina de expiração e as rotas do PDF + junções).
-- RECUSA, sem mudar nada:
--   - DZ23_F3_PDF_DOWN_NOT_IN_TRANSACTION: rodado fora de uma transação explícita (cada comando sozinho deixaria o banco
--     pela metade);
--   - DZ23_F3_PDF_DOWN_HAS_ROWS:fin_statement_pdf_batches / :fin_statement_pdf_lines: há extrato em PDF lido (lote é a
--     trilha da conferência: quem conferiu, hash, diferença aceita);
--   - DZ23_F3_PDF_DOWN_HAS_ROWS:fin_statement_imports.pdf: há importação de origem 'pdf' (a restrição antiga não a aceita
--     e as linhas do extrato dependem dela).
-- A conferência é à prova de RLS (trava exclusiva + NO FORCE + row_security off): "nenhuma" não mente.
-- F3-FIX10: a mudança é um ÚNICO comando (DO) que confere a transação de novo: mesmo no psql em autocommit e sem
-- ON_ERROR_STOP (a recusa não para os comandos seguintes), nada muda. Com a 20261203001804 aplicada recusa
-- (DZ23_F3_PDF_DOWN_DEPENDENT_MIGRATION): ordem inversa.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3pdf_down_tx$
BEGIN
  -- Fora de BEGIN (cada comando na sua transação, ou o arquivo inteiro numa transação implícita de um comando só) o
  -- início da transação é o início do comando: recusa.
  IF pg_catalog.transaction_timestamp() = pg_catalog.statement_timestamp() THEN
    RAISE EXCEPTION 'DZ23_F3_PDF_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261203001803_f3_pdf_extratos_conferencia.sql  depois  COMMIT;';
  END IF;
END
$f3pdf_down_tx$;

DO $f3pdf_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_PDF_DOWN_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.fin_statement_pdf_batches') IS NULL OR pg_catalog.to_regclass('public.fin_statement_pdf_lines') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_PDF_DOWN_DEPENDENCY_MISSING'
      USING HINT = 'A 20261203001803_f3_pdf_extratos_conferencia.sql não está aplicada.';
  END IF;
END
$f3pdf_down_role$;

-- F3-FIX10 (auditoria lote 13, Qwen): tudo o que muda o banco vai num ÚNICO comando, que confere a transação de novo.
-- No psql em autocommit e sem ON_ERROR_STOP a recusa acima não para os comandos seguintes; antes eles rodavam sozinhos
-- (NO FORCE, DROP TABLE…) e o banco ficava pela metade. Um comando só é atômico: recusa → nada muda.
DO $f3pdf_down_apply$
BEGIN
  IF pg_catalog.transaction_timestamp() = pg_catalog.statement_timestamp() THEN
    RAISE EXCEPTION 'DZ23_F3_PDF_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261203001803_f3_pdf_extratos_conferencia.sql  depois  COMMIT;';
  END IF;
  -- F3-FIX10: com a 20261203001804 aplicada (índice único de import_id), desfaça-a antes: ordem inversa.
  IF pg_catalog.to_regclass('public.fin_statement_pdf_batches_import_key') IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F3_PDF_DOWN_DEPENDENT_MIGRATION:20261203001804_f3_fix10_import_unico_e_menu_fixado.sql'
      USING HINT = 'Desfaça antes a 20261203001804 (down/ e a linha em schema_migrations): os downs vão em ordem inversa.';
  END IF;

  LOCK TABLE public.fin_statement_imports IN ACCESS EXCLUSIVE MODE;
  LOCK TABLE public.fin_statement_pdf_batches IN ACCESS EXCLUSIVE MODE;
  LOCK TABLE public.fin_statement_pdf_lines IN ACCESS EXCLUSIVE MODE;
  ALTER TABLE public.fin_statement_imports NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE public.fin_statement_pdf_batches NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE public.fin_statement_pdf_lines NO FORCE ROW LEVEL SECURITY;
  PERFORM pg_catalog.set_config('row_security', 'off', true);

  IF EXISTS (SELECT 1 FROM public.fin_statement_pdf_batches) THEN
    RAISE EXCEPTION 'DZ23_F3_PDF_DOWN_HAS_ROWS:fin_statement_pdf_batches'
      USING HINT = 'Há extrato em PDF lido (o lote é a trilha da conferência). Corrija para a frente.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.fin_statement_pdf_lines) THEN
    RAISE EXCEPTION 'DZ23_F3_PDF_DOWN_HAS_ROWS:fin_statement_pdf_lines'
      USING HINT = 'Há linha de rascunho de extrato em PDF.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.fin_statement_imports AS s WHERE s.source = 'pdf') THEN
    RAISE EXCEPTION 'DZ23_F3_PDF_DOWN_HAS_ROWS:fin_statement_imports.pdf'
      USING HINT = 'Há importação de extrato de origem pdf; a restrição antiga não a aceita.';
  END IF;

  SET LOCAL row_security TO DEFAULT;
  ALTER TABLE public.fin_statement_imports FORCE ROW LEVEL SECURITY;

  DROP TABLE public.fin_statement_pdf_lines;
  DROP TABLE public.fin_statement_pdf_batches;
  DROP FUNCTION dz23_private.fin_statement_pdf_line_guard();
  DROP FUNCTION dz23_private.fin_statement_pdf_batch_guard();

  ALTER TABLE public.fin_statement_imports DROP CONSTRAINT fin_statement_imports_source_check;
  ALTER TABLE public.fin_statement_imports ADD CONSTRAINT fin_statement_imports_source_check CHECK (source = ANY (ARRAY['ofx'::text, 'csv'::text, 'open_finance'::text]));
END
$f3pdf_down_apply$;

SET LOCAL search_path TO DEFAULT;
