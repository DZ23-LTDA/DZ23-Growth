-- F4-B1: tabelas fiscais de referência ampliadas. Migração para a frente; roda na transação do motor, como
-- dz23_migrator. Não apaga nem reescreve dado da F2 (NCM, CEST, NBS e cClassTrib continuam como estão).
--
-- O que muda:
--   1. fiscal_reference_codes ganha `attributes` (jsonb, sempre um objeto; padrão '{}') e `parent_code`
--      (ex.: município → UF; cClassTrib → CST IBS/CBS). O CHECK de `code_type` passa a aceitar 15 tipos
--      (os 4 da F2 e CFOP, CST do ICMS/IPI/PIS-COFINS/IBS-CBS, CSOSN, município IBGE, UF, LC 116, TIPI e
--      indOp) e o CHECK de `code` ganha a forma de cada tipo novo. Os padrões são os de
--      FISCAL_CODE_PATTERNS (backend/shared/src/fiscal-codes.ts); o teste estático confere a igualdade.
--      Índice (code_type, parent_code) para listar os filhos de um pai.
--   2. fiscal_reference_loads: histórico SÓ-INSERÇÃO de cada carga (tipo, fonte, versão, sha256 do arquivo,
--      linhas, quando e quem). A tabela de códigos guarda o estado atual; este registro diz QUAL versão
--      estava carregada em cada data (bi-temporal da própria tabela de referência).
--
-- Limites e escolhas:
--   - O importador limita `attributes` a 4 KB de JSON canônico (UTF-8). O banco confere o objeto e um
--     teto de 8 KB sobre a forma jsonb::text, que é maior que a canônica (espaços após ":" e ","),
--     para nunca recusar o que o importador aceitou. É rede de segurança, não a regra.
--   - `parent_code` só tem a forma (A-Z e 0-9, até 12): o pai tem vigência própria e a tabela do pai
--     pode vir em outra carga, então não há chave estrangeira. O importador confere o pai quando a mesma
--     carga traz a tabela dele.
--   - Tabela GLOBAL, sem inquilino, igual a fiscal_reference_codes (20261202000300): sem as colunas
--     padrão de empresa. Escrita só pelo dz23_migrator (script importar-tabelas-fiscais); o app só lê.
--
-- lock_timeout curto: ALTER TABLE e CREATE INDEX pegam trava; com fila de bloqueio, falha rápido em vez de
-- parar a API. A tabela tem dezenas de milhares de linhas: a conferência dos CHECK é imediata.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4_tabelas_fiscais_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_TABELAS_FISCAIS_AMPLIADAS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.fiscal_reference_codes') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F4_TABELAS_FISCAIS_AMPLIADAS_BASE_MISSING'
      USING HINT = 'Aplique antes a 20261202000300_f2_tabelas_fiscais_referencia.sql.';
  END IF;
END
$f4_tabelas_fiscais_role$;

ALTER TABLE public.fiscal_reference_codes
    ADD COLUMN attributes jsonb DEFAULT '{}'::jsonb NOT NULL,
    ADD COLUMN parent_code text;

ALTER TABLE public.fiscal_reference_codes
  ADD CONSTRAINT fiscal_reference_codes_attributes_check CHECK (pg_catalog.jsonb_typeof(attributes) = 'object' AND pg_catalog.octet_length(attributes::text) <= 8192),
  ADD CONSTRAINT fiscal_reference_codes_parent_code_check CHECK (parent_code IS NULL OR parent_code ~ '^[0-9A-Z]{1,12}$');

ALTER TABLE public.fiscal_reference_codes
  DROP CONSTRAINT fiscal_reference_codes_type_check,
  DROP CONSTRAINT fiscal_reference_codes_code_check;

ALTER TABLE public.fiscal_reference_codes
  ADD CONSTRAINT fiscal_reference_codes_type_check CHECK (code_type IN ('ncm', 'cest', 'nbs', 'cclasstrib', 'cfop', 'cst_icms', 'csosn', 'cst_ipi', 'cst_pis_cofins', 'cst_ibscbs', 'ibge_municipio', 'uf', 'lc116', 'tipi', 'ind_op'));

ALTER TABLE public.fiscal_reference_codes
  ADD CONSTRAINT fiscal_reference_codes_code_check CHECK (
    (code_type = 'ncm' AND code ~ '^[0-9]{8}$')
    OR (code_type = 'cest' AND code ~ '^[0-9]{7}$')
    OR (code_type = 'nbs' AND code ~ '^[0-9]{9}$')
    OR (code_type = 'cclasstrib' AND code ~ '^[0-9]{6}$')
    OR (code_type = 'cfop' AND code ~ '^[123567][0-9]{3}$')
    OR (code_type = 'cst_icms' AND code ~ '^[0-9]{2}$')
    OR (code_type = 'csosn' AND code ~ '^[0-9]{3}$')
    OR (code_type = 'cst_ipi' AND code ~ '^[0-9]{2}$')
    OR (code_type = 'cst_pis_cofins' AND code ~ '^[0-9]{2}$')
    OR (code_type = 'cst_ibscbs' AND code ~ '^[0-9]{3}$')
    OR (code_type = 'ibge_municipio' AND code ~ '^[0-9]{7}$')
    OR (code_type = 'uf' AND code ~ '^[A-Z]{2}$')
    OR (code_type = 'lc116' AND code ~ '^[0-9]{4}$')
    OR (code_type = 'tipi' AND code ~ '^[0-9]{8}$')
    OR (code_type = 'ind_op' AND code ~ '^[0-9]{6}$')
  );

CREATE INDEX idx_fiscal_reference_codes_type_parent ON public.fiscal_reference_codes (code_type, parent_code);

CREATE TABLE public.fiscal_reference_loads (
    load_id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    code_type text NOT NULL,
    source text NOT NULL,
    source_version text NOT NULL,
    file_sha256 text NOT NULL,
    row_count integer NOT NULL,
    inserted_rows integer NOT NULL,
    updated_rows integer NOT NULL,
    closed_rows integer NOT NULL,
    loaded_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    loaded_by text DEFAULT SESSION_USER NOT NULL,
    CONSTRAINT fiscal_reference_loads_pkey PRIMARY KEY (load_id),
    CONSTRAINT fiscal_reference_loads_type_check CHECK (code_type IN ('ncm', 'cest', 'nbs', 'cclasstrib', 'cfop', 'cst_icms', 'csosn', 'cst_ipi', 'cst_pis_cofins', 'cst_ibscbs', 'ibge_municipio', 'uf', 'lc116', 'tipi', 'ind_op')),
    CONSTRAINT fiscal_reference_loads_source_check CHECK (pg_catalog.char_length(source) BETWEEN 1 AND 300 AND pg_catalog.char_length(source_version) BETWEEN 1 AND 300),
    CONSTRAINT fiscal_reference_loads_sha_check CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
    CONSTRAINT fiscal_reference_loads_counts_check CHECK (row_count >= 1 AND inserted_rows >= 0 AND updated_rows >= 0 AND closed_rows >= 0),
    CONSTRAINT fiscal_reference_loads_by_check CHECK (pg_catalog.char_length(loaded_by) BETWEEN 1 AND 200)
);

CREATE INDEX idx_fiscal_reference_loads_type_loaded ON public.fiscal_reference_loads (code_type, loaded_at DESC);

ALTER TABLE public.fiscal_reference_loads ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fiscal_reference_loads FORCE ROW LEVEL SECURITY;
-- Dado público sem inquilino: o app lê todas as linhas, mas só dentro de uma transação com escopo de
-- inquilino (a rota exige sessão). Sem escopo (current_setting devolve NULL ou ''), nada. Não há política de
-- escrita para o app.
CREATE POLICY fiscal_reference_loads_app_select ON public.fiscal_reference_loads FOR SELECT TO dz23_app
  USING (COALESCE(pg_catalog.current_setting('dz23.tenant_id'::text, true), ''::text) <> ''::text);
CREATE POLICY fiscal_reference_loads_migrator ON public.fiscal_reference_loads TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Privilégio mínimo: desfaz o ALTER DEFAULT PRIVILEGES do ambiente (que daria escrita ao app) antes do GRANT.
REVOKE ALL ON TABLE public.fiscal_reference_loads FROM PUBLIC;
REVOKE ALL ON TABLE public.fiscal_reference_loads FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT ON TABLE public.fiscal_reference_loads TO dz23_app;

-- Só-inserção: UPDATE, DELETE e TRUNCATE são recusados por gatilho, até para o dono. Para corrigir uma carga
-- errada, carrega-se a versão certa; o registro da errada fica como história.
CREATE FUNCTION dz23_private.fiscal_reference_loads_reject_mutation() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $reject$
BEGIN
  RAISE EXCEPTION 'DZ23_FISCAL_REFERENCE_LOADS_APPEND_ONLY' USING ERRCODE = '42501',
    HINT = 'DZ23_FISCAL_REFERENCE_LOADS_APPEND_ONLY',
    DETAIL = pg_catalog.format('%s em %s: o histórico de cargas só recebe inserção.', TG_OP, TG_TABLE_NAME);
END;
$reject$;
ALTER FUNCTION dz23_private.fiscal_reference_loads_reject_mutation() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fiscal_reference_loads_reject_mutation() FROM PUBLIC;

CREATE TRIGGER trg_fiscal_reference_loads_append_only BEFORE UPDATE OR DELETE ON public.fiscal_reference_loads FOR EACH ROW EXECUTE FUNCTION dz23_private.fiscal_reference_loads_reject_mutation();
CREATE TRIGGER trg_fiscal_reference_loads_no_truncate BEFORE TRUNCATE ON public.fiscal_reference_loads FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.fiscal_reference_loads_reject_mutation();

-- Conferência final: colunas, CHECK, RLS forçado, exatamente as 2 políticas, privilégio efetivo, gatilhos
-- ligados e a função só-inserção (dono, search_path fixo, sem EXECUTE para PUBLIC). Se algo sobrar ou faltar,
-- a migração falha e desfaz tudo.
DO $f4_tabelas_fiscais_check$
DECLARE
  runtime_role text;
BEGIN
  IF (
    SELECT pg_catalog.count(*) FROM pg_catalog.pg_attribute a
     WHERE a.attrelid = 'public.fiscal_reference_codes'::pg_catalog.regclass AND NOT a.attisdropped AND a.attnotnull = (a.attname = 'attributes')
       AND ((a.attname = 'attributes' AND a.atttypid = 'pg_catalog.jsonb'::pg_catalog.regtype)
         OR (a.attname = 'parent_code' AND a.atttypid = 'pg_catalog.text'::pg_catalog.regtype))
  ) <> 2 THEN
    RAISE EXCEPTION 'DZ23_F4_TABELAS_FISCAIS_AMPLIADAS_COLUMNS_MISSING';
  END IF;
  IF (
    SELECT pg_catalog.count(*) FROM pg_catalog.pg_constraint c
     WHERE c.conrelid = 'public.fiscal_reference_codes'::pg_catalog.regclass AND c.contype = 'c'
       AND c.conname IN ('fiscal_reference_codes_attributes_check', 'fiscal_reference_codes_parent_code_check', 'fiscal_reference_codes_type_check', 'fiscal_reference_codes_code_check')
  ) <> 4 OR (
    SELECT pg_catalog.count(*) FROM pg_catalog.pg_constraint c
     WHERE c.conrelid = 'public.fiscal_reference_loads'::pg_catalog.regclass AND c.contype = 'c'
  ) <> 5 THEN
    RAISE EXCEPTION 'DZ23_F4_TABELAS_FISCAIS_AMPLIADAS_CHECK_MISSING';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c
    WHERE c.oid = 'public.fiscal_reference_loads'::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity
  ) THEN
    RAISE EXCEPTION 'DZ23_F4_TABELAS_FISCAIS_AMPLIADAS_RLS_MISSING';
  END IF;
  IF (
    SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy p
    WHERE p.polrelid = 'public.fiscal_reference_loads'::pg_catalog.regclass
      AND p.polname IN ('fiscal_reference_loads_app_select', 'fiscal_reference_loads_migrator')
  ) <> 2 OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_policy p
    WHERE p.polrelid = 'public.fiscal_reference_loads'::pg_catalog.regclass
      AND p.polname NOT IN ('fiscal_reference_loads_app_select', 'fiscal_reference_loads_migrator')
  ) OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_policy p
    WHERE p.polrelid = 'public.fiscal_reference_loads'::pg_catalog.regclass
      AND p.polname = 'fiscal_reference_loads_app_select' AND p.polcmd <> 'r'
  ) THEN
    RAISE EXCEPTION 'DZ23_F4_TABELAS_FISCAIS_AMPLIADAS_POLICY_MISSING';
  END IF;
  FOREACH runtime_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_table_privilege(runtime_role, 'public.fiscal_reference_loads', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR pg_catalog.has_any_column_privilege(runtime_role, 'public.fiscal_reference_loads', 'INSERT,UPDATE,REFERENCES')
       OR pg_catalog.has_table_privilege(runtime_role, 'public.fiscal_reference_codes', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR pg_catalog.has_any_column_privilege(runtime_role, 'public.fiscal_reference_codes', 'INSERT,UPDATE,REFERENCES') THEN
      RAISE EXCEPTION 'DZ23_F4_TABELAS_FISCAIS_AMPLIADAS_PRIVILEGE:%', runtime_role;
    END IF;
    IF runtime_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(runtime_role, 'public.fiscal_reference_loads', 'SELECT') THEN
      RAISE EXCEPTION 'DZ23_F4_TABELAS_FISCAIS_AMPLIADAS_PRIVILEGE:%', runtime_role;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.fiscal_reference_loads', 'SELECT') THEN
    RAISE EXCEPTION 'DZ23_F4_TABELAS_FISCAIS_AMPLIADAS_APP_ACCESS_MISSING';
  END IF;
  IF (
    SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger t
    WHERE t.tgrelid = 'public.fiscal_reference_loads'::pg_catalog.regclass AND NOT t.tgisinternal AND t.tgenabled <> 'D'
      AND t.tgname IN ('trg_fiscal_reference_loads_append_only', 'trg_fiscal_reference_loads_no_truncate')
  ) <> 2 OR NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t
    WHERE t.tgrelid = 'public.fiscal_reference_codes'::pg_catalog.regclass AND NOT t.tgisinternal AND t.tgenabled <> 'D'
      AND t.tgname = 'trg_fiscal_reference_codes_search_text'
  ) THEN
    RAISE EXCEPTION 'DZ23_F4_TABELAS_FISCAIS_AMPLIADAS_TRIGGER_MISSING';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p
     WHERE p.oid = 'dz23_private.fiscal_reference_loads_reject_mutation()'::pg_catalog.regprocedure
       AND p.proowner = 'dz23_migrator'::pg_catalog.regrole
       AND NOT p.prosecdef
       AND p.proconfig = ARRAY['search_path=pg_catalog']::pg_catalog.text[]
       AND NOT EXISTS (
         SELECT 1 FROM pg_catalog.aclexplode(COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))) acl WHERE acl.grantee = 0
       )
  ) THEN
    RAISE EXCEPTION 'DZ23_F4_TABELAS_FISCAIS_AMPLIADAS_FUNCTION';
  END IF;
END
$f4_tabelas_fiscais_check$;

SET LOCAL search_path TO DEFAULT;
