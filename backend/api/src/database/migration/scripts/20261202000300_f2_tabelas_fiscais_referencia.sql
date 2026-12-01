-- F2-A5: tabelas fiscais de referência (NCM, CEST, NBS e cClassTrib do IBS/CBS). Migração para a
-- frente; roda na transação do motor, como dz23_migrator. Não altera tabela existente nem apaga dado.
--
-- Tabela GLOBAL, sem inquilino: é o dado público dos órgãos oficiais (Siscomex/Receita, CONFAZ,
-- NFS-e Nacional, calculadora RTC), igual para todas as empresas. Por isso não tem as colunas do
-- bloco padrão (tenant_id, company_id, created_by...): não há dono nem empresa, e a identidade da
-- linha é a chave (tipo, código, início de vigência). Quem carregou e de onde ficam em source e
-- source_version (o manifesto versionado em backend/data/tabelas-fiscais/ tem URL e sha256).
--
-- Proteções:
--   1. RLS ligado e forçado, com política só de LEITURA para dz23_app, que exige escopo de inquilino
--      na transação (dz23.tenant_id preenchido): sem sessão de empresa, nada (falha fechado como as
--      demais tabelas). Não há política de escrita para o app.
--   2. Privilégio mínimo: dz23_app só SELECT; nenhum outro papel de execução alcança a tabela.
--      Escrita só pelo dz23_migrator, pelo script backend/scripts/importar-tabelas-fiscais.ts.
--   3. search_text (normalização única dz23_private.search_normalize, a mesma da busca F1-G1)
--      mantida por gatilho, com índice trigram para a busca por texto (até 20 resultados).
--
-- lock_timeout curto: CREATE TABLE/POLICY/TRIGGER/INDEX pegam trava rápida em tabela nova; com fila
-- de bloqueio, falha rápido em vez de parar a API.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_tabelas_fiscais_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_TABELAS_FISCAIS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  -- A busca usa a normalização da F1-G1 (20261201140000); sem ela, para aqui com motivo claro.
  IF pg_catalog.to_regprocedure('dz23_private.search_normalize(text)') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F2_TABELAS_FISCAIS_SEARCH_NORMALIZE_MISSING'
      USING HINT = 'Aplique antes a 20261201140000_workspace_search.sql.';
  END IF;
END
$f2_tabelas_fiscais_role$;

CREATE TABLE public.fiscal_reference_codes (
    code_type text NOT NULL,
    code text NOT NULL,
    description text NOT NULL,
    valid_from date NOT NULL,
    valid_to date,
    source text NOT NULL,
    source_version text NOT NULL,
    search_text text DEFAULT ''::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT fiscal_reference_codes_pkey PRIMARY KEY (code_type, code, valid_from),
    CONSTRAINT fiscal_reference_codes_type_check CHECK (code_type IN ('ncm', 'cest', 'nbs', 'cclasstrib')),
    CONSTRAINT fiscal_reference_codes_code_check CHECK (
      (code_type = 'ncm' AND code ~ '^[0-9]{8}$')
      OR (code_type = 'cest' AND code ~ '^[0-9]{7}$')
      OR (code_type = 'nbs' AND code ~ '^[0-9]{9}$')
      OR (code_type = 'cclasstrib' AND code ~ '^[0-9]{6}$')
    ),
    CONSTRAINT fiscal_reference_codes_description_check CHECK (pg_catalog.char_length(description) BETWEEN 1 AND 1000),
    CONSTRAINT fiscal_reference_codes_validity_check CHECK (valid_to IS NULL OR valid_to >= valid_from),
    CONSTRAINT fiscal_reference_codes_source_check CHECK (pg_catalog.char_length(source) BETWEEN 1 AND 300 AND pg_catalog.char_length(source_version) BETWEEN 1 AND 300)
);

-- A chave primária já cobre "código exato" e "prefixo do código" (code LIKE '1006%') por tipo.
CREATE INDEX idx_fiscal_reference_codes_search_text ON public.fiscal_reference_codes USING gin (search_text public.gin_trgm_ops);

ALTER TABLE public.fiscal_reference_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fiscal_reference_codes FORCE ROW LEVEL SECURITY;
-- Dado público sem inquilino: o app lê todas as linhas, mas só dentro de uma transação com escopo de
-- inquilino (a rota exige sessão). Sem escopo (current_setting devolve NULL ou ''), nada.
CREATE POLICY fiscal_reference_codes_app_select ON public.fiscal_reference_codes FOR SELECT TO dz23_app
  USING (COALESCE(pg_catalog.current_setting('dz23.tenant_id'::text, true), ''::text) <> ''::text);
CREATE POLICY fiscal_reference_codes_migrator ON public.fiscal_reference_codes TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Privilégio mínimo: desfaz o ALTER DEFAULT PRIVILEGES do ambiente (que daria INSERT/UPDATE/DELETE
-- ao app) antes do GRANT.
REVOKE ALL ON TABLE public.fiscal_reference_codes FROM PUBLIC;
REVOKE ALL ON TABLE public.fiscal_reference_codes FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT ON TABLE public.fiscal_reference_codes TO dz23_app;

-- search_text: código (só dígitos) e descrição, normalizados como a busca da F1-G1. Carimba
-- updated_at e mantém created_at na atualização.
CREATE FUNCTION dz23_private.fiscal_reference_codes_search_text() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $search$
BEGIN
  NEW.search_text := pg_catalog.left(dz23_private.search_normalize(NEW.code || ' ' || NEW.description), 4000);
  IF TG_OP = 'UPDATE' THEN
    NEW.created_at := OLD.created_at;
    NEW.updated_at := pg_catalog.now();
  END IF;
  RETURN NEW;
END;
$search$;
REVOKE ALL ON FUNCTION dz23_private.fiscal_reference_codes_search_text() FROM PUBLIC;

CREATE TRIGGER trg_fiscal_reference_codes_search_text BEFORE INSERT OR UPDATE ON public.fiscal_reference_codes FOR EACH ROW EXECUTE FUNCTION dz23_private.fiscal_reference_codes_search_text();

-- Conferência final: RLS forçado, exatamente as 2 políticas, privilégio efetivo e gatilho ligado.
-- Se algo sobrar ou faltar, a migração falha e desfaz tudo.
DO $f2_tabelas_fiscais_check$
DECLARE
  runtime_role text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c
    WHERE c.oid = 'public.fiscal_reference_codes'::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_TABELAS_FISCAIS_RLS_MISSING';
  END IF;
  IF (
    SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy p
    WHERE p.polrelid = 'public.fiscal_reference_codes'::pg_catalog.regclass
      AND p.polname IN ('fiscal_reference_codes_app_select', 'fiscal_reference_codes_migrator')
  ) <> 2 OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_policy p
    WHERE p.polrelid = 'public.fiscal_reference_codes'::pg_catalog.regclass
      AND p.polname NOT IN ('fiscal_reference_codes_app_select', 'fiscal_reference_codes_migrator')
  ) OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_policy p
    WHERE p.polrelid = 'public.fiscal_reference_codes'::pg_catalog.regclass
      AND p.polname = 'fiscal_reference_codes_app_select' AND p.polcmd <> 'r'
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_TABELAS_FISCAIS_POLICY_MISSING';
  END IF;
  FOREACH runtime_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_table_privilege(runtime_role, 'public.fiscal_reference_codes', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR pg_catalog.has_any_column_privilege(runtime_role, 'public.fiscal_reference_codes', 'INSERT,UPDATE,REFERENCES') THEN
      RAISE EXCEPTION 'DZ23_F2_TABELAS_FISCAIS_PRIVILEGE:%', runtime_role;
    END IF;
    IF runtime_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(runtime_role, 'public.fiscal_reference_codes', 'SELECT') THEN
      RAISE EXCEPTION 'DZ23_F2_TABELAS_FISCAIS_PRIVILEGE:%', runtime_role;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.fiscal_reference_codes', 'SELECT') THEN
    RAISE EXCEPTION 'DZ23_F2_TABELAS_FISCAIS_APP_ACCESS_MISSING';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t
    WHERE t.tgrelid = 'public.fiscal_reference_codes'::pg_catalog.regclass AND NOT t.tgisinternal AND t.tgenabled <> 'D'
      AND t.tgname = 'trg_fiscal_reference_codes_search_text'
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_TABELAS_FISCAIS_TRIGGER_MISSING';
  END IF;
END
$f2_tabelas_fiscais_check$;

SET LOCAL search_path TO DEFAULT;
