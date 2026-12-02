-- F2-E1: importação por planilha (CSV/XLSX) com prévia, erros por linha e lote desfazível.
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Não altera tabela
-- existente nem apaga dado (parties e catalog_items já têm import_batch_id desde B1/B2).
--
--   data_import_batches  um lote por planilha enviada: destino, fonte, estado, hash do arquivo,
--                        contagens, mapeamento das colunas (jsonb, lista), modo de duplicado, chave
--                        de idempotência da gravação e os resultados (gravação e desfazer).
--   data_import_rows     uma linha da planilha por registro: estado, erros (jsonb, lista), células
--                        originais (raw, para remapear e para o CSV de erros), colunas que eram
--                        fórmula, o registro normalizado e o id do registro criado/atualizado.
--
-- Proteções:
--   1. Uma linha por número no lote (UNIQUE) e FK composta (tenant_id, company_id, batch_id): linha
--      nunca aponta para lote de outra empresa.
--   2. Domínios no banco (CHECK) iguais aos do TypeScript (backend/api/src/imports/import.types.ts):
--      destino, fonte, estado do lote e da linha, modo de duplicado; contagens até 20 000; hash
--      SHA-256 em hexadecimal; nome do arquivo até 255; chave de 8 a 200; JSON em lista.
--   3. RLS ligado e forçado; políticas <tabela>_app_select/insert/update pela empresa da transação
--      (sem escopo, nada) e <tabela>_migrator.
--   4. Privilégio mínimo: o app lê, insere e atualiza SÓ as colunas de estado (o arquivo original da
--      linha — raw — e o hash do lote não mudam depois de gravados); nunca apaga (desfazer muda o
--      estado do lote). Os demais papéis de execução não alcançam as tabelas.
--
-- lock_timeout curto: CREATE TABLE/INDEX pegam trava rápida; com fila de bloqueio, falha rápido.
--
-- Reversão manual: scripts/down/20261202001400_f2_importacoes.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_importacoes_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_IMPORTACOES_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.parties') IS NULL OR pg_catalog.to_regclass('public.catalog_items') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F2_IMPORTACOES_DEPENDENCY_MISSING'
      USING HINT = 'As migrações 20261202000400_f2_pessoas e 20261202000500_f2_catalogo precisam estar aplicadas.';
  END IF;
END
$f2_importacoes_role$;

CREATE TABLE public.data_import_batches (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    target text NOT NULL,
    source text NOT NULL,
    status text DEFAULT 'previa'::text NOT NULL,
    file_name text NOT NULL,
    file_sha256 text NOT NULL,
    total integer DEFAULT 0 NOT NULL,
    valid integer DEFAULT 0 NOT NULL,
    invalid integer DEFAULT 0 NOT NULL,
    duplicates integer DEFAULT 0 NOT NULL,
    created_count integer DEFAULT 0 NOT NULL,
    updated_count integer DEFAULT 0 NOT NULL,
    column_map jsonb DEFAULT '[]'::jsonb NOT NULL,
    duplicate_mode text,
    commit_key text,
    commit_result jsonb,
    undo_result jsonb,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    deleted_at timestamp with time zone,
    CONSTRAINT data_import_batches_pkey PRIMARY KEY (id),
    CONSTRAINT data_import_batches_scope_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT data_import_batches_scope_check CHECK (((pg_catalog.char_length(tenant_id) >= 1) AND (pg_catalog.char_length(tenant_id) <= 200) AND (pg_catalog.char_length(company_id) >= 1) AND (pg_catalog.char_length(company_id) <= 200))),
    CONSTRAINT data_import_batches_target_check CHECK (target IN ('clientes', 'fornecedores', 'produtos', 'servicos')),
    CONSTRAINT data_import_batches_source_check CHECK (source IN ('dz23', 'planilha', 'conta_azul', 'bling', 'omie', 'tiny')),
    CONSTRAINT data_import_batches_status_check CHECK (status IN ('previa', 'processando', 'concluida', 'parcial', 'desfeita', 'falhou')),
    CONSTRAINT data_import_batches_duplicate_mode_check CHECK (((duplicate_mode IS NULL) OR (duplicate_mode = ANY (ARRAY['pular'::text, 'atualizar'::text])))),
    CONSTRAINT data_import_batches_counts_check CHECK (((total >= 0) AND (total <= 20000) AND (valid >= 0) AND (invalid >= 0) AND (duplicates >= 0) AND ((valid + invalid + duplicates) <= total) AND (created_count >= 0) AND (updated_count >= 0) AND ((created_count + updated_count) <= total))),
    CONSTRAINT data_import_batches_sha256_check CHECK ((file_sha256 ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT data_import_batches_file_name_check CHECK (((pg_catalog.char_length(file_name) >= 1) AND (pg_catalog.char_length(file_name) <= 255))),
    CONSTRAINT data_import_batches_commit_key_check CHECK (((commit_key IS NULL) OR ((pg_catalog.char_length(commit_key) >= 8) AND (pg_catalog.char_length(commit_key) <= 200)))),
    CONSTRAINT data_import_batches_column_map_check CHECK ((pg_catalog.jsonb_typeof(column_map) = 'array'::text)),
    CONSTRAINT data_import_batches_actor_check CHECK ((((pg_catalog.char_length(created_by) >= 1) AND (pg_catalog.char_length(created_by) <= 200)) AND ((updated_by IS NULL) OR (pg_catalog.char_length(updated_by) <= 200))))
);

CREATE TABLE public.data_import_rows (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    batch_id uuid NOT NULL,
    row_number integer NOT NULL,
    status text NOT NULL,
    errors jsonb DEFAULT '[]'::jsonb NOT NULL,
    raw jsonb DEFAULT '[]'::jsonb NOT NULL,
    formula_columns integer[] DEFAULT '{}'::integer[] NOT NULL,
    normalized jsonb,
    record_id uuid,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    deleted_at timestamp with time zone,
    CONSTRAINT data_import_rows_pkey PRIMARY KEY (id),
    CONSTRAINT data_import_rows_batch_row_key UNIQUE (tenant_id, company_id, batch_id, row_number),
    CONSTRAINT data_import_rows_batch_fkey FOREIGN KEY (tenant_id, company_id, batch_id) REFERENCES public.data_import_batches(tenant_id, company_id, id),
    CONSTRAINT data_import_rows_scope_check CHECK (((pg_catalog.char_length(tenant_id) >= 1) AND (pg_catalog.char_length(tenant_id) <= 200) AND (pg_catalog.char_length(company_id) >= 1) AND (pg_catalog.char_length(company_id) <= 200))),
    CONSTRAINT data_import_rows_status_check CHECK (status IN ('valida', 'invalida', 'duplicada', 'criada', 'atualizada', 'pulada')),
    CONSTRAINT data_import_rows_row_number_check CHECK (((row_number >= 1) AND (row_number <= 1048576))),
    CONSTRAINT data_import_rows_json_check CHECK (((pg_catalog.jsonb_typeof(errors) = 'array'::text) AND (pg_catalog.jsonb_typeof(raw) = 'array'::text))),
    CONSTRAINT data_import_rows_normalized_check CHECK (((normalized IS NULL) OR (pg_catalog.jsonb_typeof(normalized) = 'object'::text))),
    CONSTRAINT data_import_rows_formula_columns_check CHECK ((pg_catalog.cardinality(formula_columns) <= 200)),
    CONSTRAINT data_import_rows_record_check CHECK (((record_id IS NULL) OR (status = ANY (ARRAY['criada'::text, 'atualizada'::text])))),
    CONSTRAINT data_import_rows_actor_check CHECK ((((pg_catalog.char_length(created_by) >= 1) AND (pg_catalog.char_length(created_by) <= 200)) AND ((updated_by IS NULL) OR (pg_catalog.char_length(updated_by) <= 200))))
);

-- O único (tenant_id, company_id, batch_id, row_number) já serve a leitura das linhas na ordem; estes
-- servem o histórico de lotes da empresa e a lista por estado (prévia, CSV de erros, desfazer).
CREATE INDEX idx_data_import_batches_scope_created ON public.data_import_batches USING btree (tenant_id, company_id, created_at DESC);
CREATE INDEX idx_data_import_rows_batch_status ON public.data_import_rows USING btree (tenant_id, company_id, batch_id, status, row_number);

ALTER TABLE public.data_import_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.data_import_batches FORCE ROW LEVEL SECURITY;
CREATE POLICY data_import_batches_app_select ON public.data_import_batches FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY data_import_batches_app_insert ON public.data_import_batches FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY data_import_batches_app_update ON public.data_import_batches FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY data_import_batches_migrator ON public.data_import_batches TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.data_import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.data_import_rows FORCE ROW LEVEL SECURITY;
CREATE POLICY data_import_rows_app_select ON public.data_import_rows FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY data_import_rows_app_insert ON public.data_import_rows FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY data_import_rows_app_update ON public.data_import_rows FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY data_import_rows_migrator ON public.data_import_rows TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Privilégio mínimo: desfaz o ALTER DEFAULT PRIVILEGES do ambiente (que daria UPDATE/DELETE em
-- todas as colunas ao app) antes do GRANT.
REVOKE ALL ON TABLE public.data_import_batches FROM PUBLIC;
REVOKE ALL ON TABLE public.data_import_batches FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.data_import_batches TO dz23_app;
GRANT UPDATE (status, total, valid, invalid, duplicates, created_count, updated_count, column_map, duplicate_mode, commit_key, commit_result, undo_result, updated_at, updated_by) ON TABLE public.data_import_batches TO dz23_app;

REVOKE ALL ON TABLE public.data_import_rows FROM PUBLIC;
REVOKE ALL ON TABLE public.data_import_rows FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.data_import_rows TO dz23_app;
GRANT UPDATE (status, errors, normalized, record_id, updated_at, updated_by) ON TABLE public.data_import_rows TO dz23_app;

-- Conferência final: RLS forçado, políticas exatas e privilégio efetivo. Se algo sobrar ou faltar,
-- a migração falha e desfaz tudo.
DO $f2_importacoes_check$
DECLARE
  table_name text;
  expected_policies text[];
  runtime_role text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['data_import_batches', 'data_import_rows'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class c
      WHERE c.oid = pg_catalog.to_regclass('public.' || table_name) AND c.relrowsecurity AND c.relforcerowsecurity
    ) THEN
      RAISE EXCEPTION 'DZ23_F2_IMPORTACOES_RLS_MISSING:%', table_name;
    END IF;

    expected_policies := ARRAY[table_name || '_app_select', table_name || '_app_insert', table_name || '_app_update', table_name || '_migrator'];
    IF (
      SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy p
      WHERE p.polrelid = pg_catalog.to_regclass('public.' || table_name) AND p.polname = ANY (expected_policies)
    ) <> pg_catalog.cardinality(expected_policies) OR EXISTS (
      SELECT 1 FROM pg_catalog.pg_policy p
      WHERE p.polrelid = pg_catalog.to_regclass('public.' || table_name) AND NOT (p.polname = ANY (expected_policies))
    ) THEN
      RAISE EXCEPTION 'DZ23_F2_IMPORTACOES_POLICY_MISSING:%', table_name;
    END IF;

    FOREACH runtime_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(runtime_role, 'public.' || table_name, 'UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN
        RAISE EXCEPTION 'DZ23_F2_IMPORTACOES_PRIVILEGE:%:%', runtime_role, table_name;
      END IF;
      IF runtime_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(runtime_role, 'public.' || table_name, 'SELECT,INSERT,UPDATE,REFERENCES') THEN
        RAISE EXCEPTION 'DZ23_F2_IMPORTACOES_PRIVILEGE:%:%', runtime_role, table_name;
      END IF;
    END LOOP;

    IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || table_name, 'SELECT')
       OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || table_name, 'INSERT') THEN
      RAISE EXCEPTION 'DZ23_F2_IMPORTACOES_APP_ACCESS_MISSING:%', table_name;
    END IF;
  END LOOP;

  -- O original não muda depois de gravado: nem o arquivo da linha, nem o hash e o destino do lote.
  IF pg_catalog.has_column_privilege('dz23_app', 'public.data_import_rows', 'raw', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.data_import_rows', 'batch_id', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.data_import_batches', 'file_sha256', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.data_import_batches', 'target', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.data_import_batches', 'tenant_id', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F2_IMPORTACOES_PRIVILEGE:dz23_app:colunas-originais';
  END IF;
  IF NOT pg_catalog.has_column_privilege('dz23_app', 'public.data_import_rows', 'status', 'UPDATE')
     OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.data_import_batches', 'status', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F2_IMPORTACOES_APP_ACCESS_MISSING:update-status';
  END IF;
END
$f2_importacoes_check$;

SET LOCAL search_path TO DEFAULT;
