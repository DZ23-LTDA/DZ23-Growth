-- F4-M3 (complemento, REQ-F4-109): MDF-e com carregamento posterior e o evento de inclusão de DF-e (110115). Migração para
-- a frente; roda na transação do motor, como dz23_migrator. Altera public.fiscal_manifests (coluna nova com padrão) e
-- public.fiscal_manifest_unloadings (troca de CHECK), troca a guarda dz23_private.f4_fiscal_manifest_child_guard() e cria
-- 1 tabela. Não apaga dado. Nenhuma função é SECURITY DEFINER.
-- Fontes: MOC MDF-e 3.00b Anexo I (regras F21–F27 do carregamento posterior; campo ide/indCarregaPosterior) e Visão Geral
-- §6.4 (evento 110115: nProt, cMunCarrega, xMunCarrega, infDoc 1-n com cMunDescarga, xMunDescarga e chNFe; regras K05 rej.
-- 708, K06 rej. 456, K08 rej. 612, K10 rej. 709) — evidencias/F04/K2/fontes/mdfe-*.
--
-- 1. public.fiscal_manifests.later_loading (indCarregaPosterior = 1), padrão false. CHECK fiscal_manifests_later_loading_check:
--    só transportador de carga própria (F24, rej. 707), UF de carregamento = UF de descarregamento (F22, rej. 704) e um só
--    município de carregamento (F21, rej. 703).
-- 2. O "ao menos um documento por município" (F26) deixa de ser CHECK de linha (o filho não enxerga o manifesto) e passa à
--    guarda dos filhos: sem carregamento posterior, ao menos um documento (F26, rej. 616); com carregamento posterior, um
--    só município de descarregamento, igual ao de carregamento (F21), e NENHUM documento (F27, rej. 706).
-- 3. public.fiscal_manifest_dfe_inclusions (SÓ-INSERÇÃO): o pedido de inclusão de DF-e de um MDF-e (marca de idempotência
--    do evento, município de carregamento da UF de início — K06 —, de descarregamento da UF de fim — K08 — e as chaves de
--    NF-e 55 pela D4 — K10). A NF-e conta como incluída SÓ quando o evento 110115 da mesma marca foi registrado com
--    protocolo (public.fiscal_document_events).
-- RLS ENABLE + FORCE com políticas por dz23.tenant_id/dz23.company_id; GRANT SELECT, INSERT a dz23_app. Bloco final falha
-- fechado. Reversão manual: scripts/down/20261210000730_f4_mdfe_carregamento_posterior.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4m3b_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_MDFE_CARREGAMENTO_POSTERIOR_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.fiscal_manifests') IS NULL
     OR pg_catalog.to_regclass('public.fiscal_manifest_unloadings') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.f4_fiscal_manifest_child_guard()') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.f4_access_keys_are_valid(text[], text)') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.f4_fiscal_reject_mutation()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F4_MDFE_CARREGAMENTO_POSTERIOR_DEPENDENCY_MISSING:%', 'manifestos e frota (20261210000720)';
  END IF;
END
$f4m3b_role$;

-- 1. Carregamento posterior no manifesto --------------------------------------------------------------------------
ALTER TABLE public.fiscal_manifests ADD COLUMN later_loading boolean DEFAULT false NOT NULL;
ALTER TABLE public.fiscal_manifests ADD CONSTRAINT fiscal_manifests_later_loading_check CHECK ((NOT later_loading)
  OR (emitter_type = 'carga_propria'::text AND start_uf = end_uf AND pg_catalog.cardinality(loading_cities) = 1));
COMMENT ON COLUMN public.fiscal_manifests.later_loading IS
  'F4-M3: ide/indCarregaPosterior = 1 (MOC MDF-e 3.00b Anexo I, F21–F27): os documentos entram depois pelo evento 110115.';
GRANT UPDATE (later_loading) ON TABLE public.fiscal_manifests TO dz23_app;

-- 2. F26 sai do CHECK de linha e vai para a guarda (que lê o manifesto) ----------------------------------------------
ALTER TABLE public.fiscal_manifest_unloadings DROP CONSTRAINT fiscal_manifest_unloadings_documents_check;

CREATE OR REPLACE FUNCTION dz23_private.f4_fiscal_manifest_child_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $child$
DECLARE
  v_start_uf text;
  v_end_uf text;
  v_later boolean;
  v_loading text[];
  v_count integer;
BEGIN
  SELECT m.start_uf, m.end_uf, m.later_loading, m.loading_cities INTO v_start_uf, v_end_uf, v_later, v_loading
    FROM public.fiscal_manifests AS m
   WHERE m.tenant_id = NEW.tenant_id AND m.company_id = NEW.company_id AND m.id = NEW.manifest_id AND m.row_version = NEW.manifest_version;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'FISCAL_MANIFEST_CHILD_VERSION' USING ERRCODE = '23514', HINT = 'DZ23_FISCAL_MANIFEST_CHILD_VERSION',
      DETAIL = 'As listas do manifesto só são gravadas para a versão atual.';
  END IF;
  IF TG_TABLE_NAME = 'fiscal_manifest_unloadings' THEN
    IF left(NEW.city_ibge, 2) IS DISTINCT FROM dz23_private.f4_uf_ibge(v_end_uf) THEN
      RAISE EXCEPTION 'FISCAL_MANIFEST_UNLOADING_UF' USING ERRCODE = '23514', HINT = 'DZ23_FISCAL_MANIFEST_UNLOADING_UF',
        DETAIL = 'O município de descarregamento tem de ser da UF de fim do manifesto (MOC MDF-e 3.00b Anexo I, F11).';
    END IF;
    IF v_later THEN
      SELECT pg_catalog.count(*)::integer INTO v_count
        FROM public.fiscal_manifest_unloadings AS u
       WHERE u.tenant_id = NEW.tenant_id AND u.company_id = NEW.company_id AND u.manifest_id = NEW.manifest_id
         AND u.manifest_version = NEW.manifest_version;
      IF v_count > 0 OR NEW.city_ibge IS DISTINCT FROM v_loading[1]
         OR (pg_catalog.cardinality(NEW.cte_keys) + pg_catalog.cardinality(NEW.nfe_keys)) <> 0 THEN
        RAISE EXCEPTION 'FISCAL_MANIFEST_LATER_LOADING' USING ERRCODE = '23514', HINT = 'DZ23_FISCAL_MANIFEST_LATER_LOADING',
          DETAIL = 'Carregamento posterior: um só município de descarregamento, igual ao de carregamento, sem documentos (MOC MDF-e 3.00b Anexo I, F21 e F27).';
      END IF;
    ELSIF (pg_catalog.cardinality(NEW.cte_keys) + pg_catalog.cardinality(NEW.nfe_keys)) < 1 THEN
      RAISE EXCEPTION 'FISCAL_MANIFEST_UNLOADING_WITHOUT_DOCUMENT' USING ERRCODE = '23514', HINT = 'DZ23_FISCAL_MANIFEST_UNLOADING_WITHOUT_DOCUMENT',
        DETAIL = 'Município de descarregamento sem documento vinculado (MOC MDF-e 3.00b Anexo I, F26).';
    END IF;
  ELSIF TG_TABLE_NAME = 'fiscal_manifest_dfe_inclusions' THEN
    IF NOT v_later THEN
      RAISE EXCEPTION 'FISCAL_MANIFEST_DFE_NOT_LATER_LOADING' USING ERRCODE = '23514', HINT = 'DZ23_FISCAL_MANIFEST_DFE_NOT_LATER_LOADING',
        DETAIL = 'Inclusão de DF-e só em MDF-e com carregamento posterior (MOC MDF-e 3.00b Visão Geral §6.4, K05).';
    END IF;
    IF left(NEW.loading_city_ibge, 2) IS DISTINCT FROM dz23_private.f4_uf_ibge(v_start_uf)
       OR left(NEW.unloading_city_ibge, 2) IS DISTINCT FROM dz23_private.f4_uf_ibge(v_end_uf) THEN
      RAISE EXCEPTION 'FISCAL_MANIFEST_DFE_UF' USING ERRCODE = '23514', HINT = 'DZ23_FISCAL_MANIFEST_DFE_UF',
        DETAIL = 'Município de carregamento da UF de início e de descarregamento da UF de fim (MOC MDF-e 3.00b Visão Geral §6.4, K06 e K08).';
    END IF;
  END IF;
  NEW.created_at := pg_catalog.now();
  RETURN NEW;
END;
$child$;
ALTER FUNCTION dz23_private.f4_fiscal_manifest_child_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_fiscal_manifest_child_guard() FROM PUBLIC;

-- 3. Pedidos de inclusão de DF-e (110115) ----------------------------------------------------------------------------
CREATE TABLE public.fiscal_manifest_dfe_inclusions (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    manifest_id uuid NOT NULL,
    manifest_version integer NOT NULL,
    fiscal_document_id uuid NOT NULL,
    event_marker text NOT NULL,
    loading_city_ibge text NOT NULL,
    unloading_city_ibge text NOT NULL,
    nfe_keys text[] NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT fiscal_manifest_dfe_inclusions_pkey PRIMARY KEY (id),
    -- Uma linha por pedido (marca de idempotência do evento).
    CONSTRAINT fiscal_manifest_dfe_inclusions_marker_key UNIQUE (tenant_id, company_id, fiscal_document_id, event_marker),
    CONSTRAINT fiscal_manifest_dfe_inclusions_manifest_fkey FOREIGN KEY (tenant_id, company_id, manifest_id) REFERENCES public.fiscal_manifests (tenant_id, company_id, id),
    CONSTRAINT fiscal_manifest_dfe_inclusions_marker_check CHECK (event_marker ~ '^[0-9a-f]{32}$'::text),
    CONSTRAINT fiscal_manifest_dfe_inclusions_city_check CHECK (loading_city_ibge ~ '^[0-9]{7}$'::text AND unloading_city_ibge ~ '^[0-9]{7}$'::text),
    -- infDoc 1-n com chNFe (modelo 55, DV pela D4 — K10, rej. 709), sem repetir.
    CONSTRAINT fiscal_manifest_dfe_inclusions_keys_check CHECK (pg_catalog.cardinality(nfe_keys) BETWEEN 1 AND 2000
      AND dz23_private.f4_access_keys_are_valid(nfe_keys, '55'::text)),
    CONSTRAINT fiscal_manifest_dfe_inclusions_numbers_check CHECK (manifest_version BETWEEN 1 AND 1000000),
    CONSTRAINT fiscal_manifest_dfe_inclusions_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200)
);

COMMENT ON TABLE public.fiscal_manifest_dfe_inclusions IS
  'F4-M3: pedido de inclusão de DF-e (evento 110115) do MDF-e com carregamento posterior. Conta só com o evento registrado com protocolo. Só-inserção.';

CREATE INDEX fiscal_manifest_dfe_inclusions_document_idx ON public.fiscal_manifest_dfe_inclusions USING btree (tenant_id, company_id, fiscal_document_id);

CREATE TRIGGER trg_fiscal_manifest_dfe_inclusions_version BEFORE INSERT ON public.fiscal_manifest_dfe_inclusions FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_manifest_child_guard();
CREATE TRIGGER trg_fiscal_manifest_dfe_inclusions_append_only BEFORE UPDATE OR DELETE ON public.fiscal_manifest_dfe_inclusions FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_fiscal_manifest_dfe_inclusions_no_truncate BEFORE TRUNCATE ON public.fiscal_manifest_dfe_inclusions FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();

DO $f4m3b_rls$
DECLARE
  v_using constant text := '(tenant_id = pg_catalog.current_setting(''dz23.tenant_id''::text, true)) AND (company_id = pg_catalog.current_setting(''dz23.company_id''::text, true))';
BEGIN
  ALTER TABLE public.fiscal_manifest_dfe_inclusions ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.fiscal_manifest_dfe_inclusions FORCE ROW LEVEL SECURITY;
  EXECUTE pg_catalog.format('CREATE POLICY fiscal_manifest_dfe_inclusions_app_select ON public.fiscal_manifest_dfe_inclusions FOR SELECT TO dz23_app USING (%s)', v_using);
  EXECUTE pg_catalog.format('CREATE POLICY fiscal_manifest_dfe_inclusions_app_insert ON public.fiscal_manifest_dfe_inclusions FOR INSERT TO dz23_app WITH CHECK (%s)', v_using);
  CREATE POLICY fiscal_manifest_dfe_inclusions_migrator ON public.fiscal_manifest_dfe_inclusions TO dz23_migrator USING (true) WITH CHECK (true);
  -- Os privilégios padrão do esquema dão SELECT/INSERT/UPDATE/DELETE a dz23_app em tabela nova: tira tudo antes do GRANT.
  REVOKE ALL ON TABLE public.fiscal_manifest_dfe_inclusions FROM PUBLIC;
  REVOKE ALL ON TABLE public.fiscal_manifest_dfe_inclusions FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
  GRANT SELECT, INSERT ON TABLE public.fiscal_manifest_dfe_inclusions TO dz23_app;
END
$f4m3b_rls$;

-- 4. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. --------------------------------------------
DO $f4m3b_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_role text;
  v_name text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c
                  WHERE c.oid = 'public.fiscal_manifest_dfe_inclusions'::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
    RAISE EXCEPTION 'DZ23_F4_MDFE_CARREGAMENTO_POSTERIOR_RLS_MISSING';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p WHERE p.polrelid = 'public.fiscal_manifest_dfe_inclusions'::pg_catalog.regclass) <> 3 THEN
    RAISE EXCEPTION 'DZ23_F4_MDFE_CARREGAMENTO_POSTERIOR_POLICY_MISSING';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_table_privilege(v_role, 'public.fiscal_manifest_dfe_inclusions', 'DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR pg_catalog.has_any_column_privilege(v_role, 'public.fiscal_manifest_dfe_inclusions', 'UPDATE')
       OR (v_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(v_role, 'public.fiscal_manifest_dfe_inclusions', 'SELECT,INSERT,REFERENCES')) THEN
      RAISE EXCEPTION 'DZ23_F4_MDFE_CARREGAMENTO_POSTERIOR_PRIVILEGE:%', v_role;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.fiscal_manifest_dfe_inclusions', 'SELECT,INSERT') THEN
    RAISE EXCEPTION 'DZ23_F4_MDFE_CARREGAMENTO_POSTERIOR_PRIVILEGE:dz23_app:select-insert';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
       WHERE t.tgrelid = 'public.fiscal_manifest_dfe_inclusions'::pg_catalog.regclass AND NOT t.tgisinternal AND t.tgenabled <> 'D'
         AND t.tgname = ANY (ARRAY['trg_fiscal_manifest_dfe_inclusions_version', 'trg_fiscal_manifest_dfe_inclusions_append_only',
                                   'trg_fiscal_manifest_dfe_inclusions_no_truncate'])) <> 3 THEN
    RAISE EXCEPTION 'DZ23_F4_MDFE_CARREGAMENTO_POSTERIOR_TRIGGER_MISSING';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc AS p
     WHERE p.oid = 'dz23_private.f4_fiscal_manifest_child_guard()'::pg_catalog.regprocedure AND p.proowner = v_migrator AND NOT p.prosecdef
       AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)
       AND p.proacl IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee <> p.proowner)) THEN
    RAISE EXCEPTION 'DZ23_F4_MDFE_CARREGAMENTO_POSTERIOR_FUNCTION_UNSAFE';
  END IF;
  -- Dono (proowner) de TODA função SECURITY DEFINER dos esquemas da aplicação: dz23_migrator.
  SELECT pg_catalog.format('%I.%I(%s)', n.nspname, p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid))
    INTO v_name
    FROM pg_catalog.pg_proc AS p
    JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
   WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')
     AND p.proowner IS DISTINCT FROM v_migrator
   LIMIT 1;
  IF v_name IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F4_MDFE_CARREGAMENTO_POSTERIOR_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f4m3b_check$;

SET LOCAL search_path TO DEFAULT;
