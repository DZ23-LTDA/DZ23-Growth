-- F3-FIX10 (auditoria lote 13, Qwen; pendência de backend da MENU-RAMO):
--   1) fin_statement_pdf_batches: o índice de import_id passa a ser ÚNICO (parcial, só quando preenchido). Um lote de PDF
--      conferido gera UMA importação; duas linhas de lote apontando para a mesma importação seriam erro de gravação.
--      Troca fin_statement_pdf_batches_import_idx (da 20261203001803, não único) por fin_statement_pdf_batches_import_key,
--      com as MESMAS colunas (as da FK composta para fin_statement_imports). Se já houvesse duplicata, a criação do
--      índice falha e a migração inteira é desfeita (nada fica pela metade).
--   2) company_settings.menu_pinned (text[], padrão vazio): itens que a empresa fixou no menu principal (antes só no
--      localStorage do navegador). Lido e gravado por GET/PATCH /api/companies/:id/settings (campo menuPinned); a API
--      valida contra a lista de módulos (backend/shared/src/menu-modules.ts). O banco garante o formato: até 25 ids,
--      cada um minúsculo ([a-z][a-z0-9_-]{0,39}), sem vazio nem nulo. RLS, gatilhos e privilégios de company_settings
--      não mudam (o app já tem UPDATE na tabela inteira; a política por empresa vale para a coluna nova).
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Não cria função, gatilho nem privilégio.
-- Reversão manual: scripts/down/20261203001804_f3_fix10_import_unico_e_menu_fixado.sql (recusa se alguma empresa tiver
-- item fixado no menu).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3fix10_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_FIX10_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.fin_statement_pdf_batches_import_idx') IS NULL OR pg_catalog.to_regclass('public.company_settings') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_FIX10_DEPENDENCY_MISSING'
      USING HINT = 'A 20261203001803_f3_pdf_extratos_conferencia.sql precisa estar aplicada.';
  END IF;
END
$f3fix10_role$;

DROP INDEX public.fin_statement_pdf_batches_import_idx;
CREATE UNIQUE INDEX fin_statement_pdf_batches_import_key ON public.fin_statement_pdf_batches USING btree (tenant_id, company_id, bank_account_id, import_id) WHERE (import_id IS NOT NULL);

ALTER TABLE public.company_settings ADD COLUMN menu_pinned text[] DEFAULT '{}'::text[] NOT NULL;
ALTER TABLE public.company_settings
  ADD CONSTRAINT company_settings_menu_pinned_check CHECK (
    pg_catalog.cardinality(menu_pinned) <= 25
    AND pg_catalog.array_position(menu_pinned, NULL::text) IS NULL
    AND NOT (''::text = ANY (menu_pinned))
    AND pg_catalog.array_to_string(menu_pinned, ','::text) ~ '^([a-z][a-z0-9_-]{0,39}(,|$))*$'::text
  );

DO $f3fix10_check$
DECLARE
  v_index text;
  v_column text;
  v_check text;
BEGIN
  SELECT pg_catalog.pg_get_indexdef(i.indexrelid) INTO v_index
    FROM pg_catalog.pg_index AS i
   WHERE i.indexrelid = pg_catalog.to_regclass('public.fin_statement_pdf_batches_import_key') AND i.indisunique AND i.indisvalid;
  SELECT pg_catalog.format_type(a.atttypid, a.atttypmod) || CASE WHEN a.attnotnull THEN ' not null' ELSE '' END INTO v_column
    FROM pg_catalog.pg_attribute AS a
   WHERE a.attrelid = 'public.company_settings'::pg_catalog.regclass AND a.attname = 'menu_pinned' AND NOT a.attisdropped;
  SELECT pg_catalog.pg_get_constraintdef(c.oid) INTO v_check
    FROM pg_catalog.pg_constraint AS c
   WHERE c.conrelid = 'public.company_settings'::pg_catalog.regclass AND c.conname = 'company_settings_menu_pinned_check' AND c.convalidated;
  IF v_index IS NULL OR pg_catalog.strpos(v_index, '(tenant_id, company_id, bank_account_id, import_id) WHERE (import_id IS NOT NULL)') = 0
     OR pg_catalog.to_regclass('public.fin_statement_pdf_batches_import_idx') IS NOT NULL
     OR v_column IS DISTINCT FROM 'text[] not null' OR v_check IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_FIX10_UP_CHECK:%|%|%', COALESCE(v_index, 'ausente'), COALESCE(v_column, 'ausente'), COALESCE(v_check, 'ausente');
  END IF;
END
$f3fix10_check$;

SET LOCAL search_path TO DEFAULT;
