-- F4-G1 (REQ-F4-015, REQ-F4-080; adendo DEC-69): arquivo fiscal imutável guardado pelo DZ23 — XML autorizado, XML de cada
-- evento, XML recebido (a F1 liga) e a representação em PDF (DANFE, DANFCE, DANFSe, DACTE, DAMDFE, DACE, DANFE-COM,
-- DANFGas). Migração para a frente; roda na transação do motor, como dz23_migrator. Cria 1 tabela, 1 função de gatilho,
-- 3 gatilhos e 1 chave única extra em public.fiscal_document_events. Não apaga nem muda dado.
--
-- 1. public.fiscal_document_files (SÓ-INSERÇÃO: UPDATE, DELETE e TRUNCATE recusados até para o dono, pela
--    dz23_private.f4_fiscal_reject_mutation da C1): uma linha por arquivo guardado, com sha256, tamanho, tipo, emissor
--    (`source`), ambiente, estabelecimento, competência (AAAA-MM da data do fato), chave, operação de origem e o caminho do
--    objeto no armazenamento (S3/MinIO). FK compostas: nota (tenant, empresa, nota), evento DA MESMA NOTA (tenant,
--    empresa, nota, evento) e estabelecimento. Classe de guarda `nota_fiscal` da matriz (20261203001800) com a versão da
--    política (FK); o prazo é lido da política vigente pelo serviço — "a validar" (PEND-07/PEND-32) → nunca expira.
--    Idempotência: (nota, tipo, evento, sha256) e (recebido, tipo, sha256); objeto único.
-- 2. dz23_private.f4_fiscal_file_stamp (BEFORE INSERT, SECURITY INVOKER, lê a nota pela RLS de quem grava): a NOTA manda —
--    estabelecimento, ambiente, chave, origem, competência e o tipo do PDF pelo modelo (o mesmo mapa de
--    PDF_KIND_BY_TYPE, archive.types.ts; o teste estático compara); XML autorizado e PDF só de nota autorizada
--    (autorizada, cancelamento pendente, cancelada); o emissor do arquivo é o que emitiu a nota; classe e versão da
--    política vigente; instante do banco. O que o app manda nesses campos é sobrescrito.
-- 3. RLS ENABLE + FORCE por dz23.tenant_id/dz23.company_id; dz23_app só SELECT e INSERT.
-- O expurgo da F3 (dz23_private.privacy_purge_expired) não lê esta tabela: nada aqui é eliminado.
-- Bloco final (falha fechada): RLS, políticas, privilégios, gatilhos, índices, FK, função (dono, search_path, ACL) e dono
-- de TODA função SECURITY DEFINER dos esquemas da aplicação.
--
-- Nenhuma função desta migração é SECURITY DEFINER. lock_timeout curto (a chave única extra pega trava por instantes).
-- Reversão manual: scripts/down/20261210000600_f4_arquivo_fiscal.sql (recusa com arquivo guardado).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4g1_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_ARQUIVO_FISCAL_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.fiscal_documents', 'public.fiscal_document_events', 'public.company_establishments',
                                    'public.privacy_retention_policies'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F4_ARQUIVO_FISCAL_DEPENDENCY_MISSING:%', dependency
        USING HINT = 'As migrações até a 20261210000550 (documentos fiscais v2) e a 20261203001800 (guarda por classe) precisam estar aplicadas.';
    END IF;
  END LOOP;
  IF pg_catalog.to_regprocedure('dz23_private.f4_fiscal_reject_mutation()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F4_ARQUIVO_FISCAL_DEPENDENCY_MISSING:%', 'dz23_private.f4_fiscal_reject_mutation()';
  END IF;
  -- (Tabela de política global, sem RLS: checagem de esquema, não de dado da empresa.)
  PERFORM 1 FROM public.privacy_retention_policies AS p WHERE p.policy_class = 'nota_fiscal';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'DZ23_F4_ARQUIVO_FISCAL_DEPENDENCY_MISSING:%', 'privacy_retention_policies.nota_fiscal';
  END IF;
END
$f4g1_role$;

-- 1. Chave extra em fiscal_document_events: a FK do arquivo garante que o evento é DA MESMA nota. ------------------
ALTER TABLE public.fiscal_document_events
    ADD CONSTRAINT fiscal_document_events_document_event_key UNIQUE (tenant_id, company_id, document_id, id);

-- 2. Arquivo fiscal ----------------------------------------------------------------------------------------------------
CREATE TABLE public.fiscal_document_files (
    id uuid NOT NULL,
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL,
    tenant_key text GENERATED ALWAYS AS ((tenant_id)::text) STORED,
    company_key text GENERATED ALWAYS AS ((company_id)::text) STORED,
    document_id uuid,
    received_id uuid,
    event_id uuid,
    kind text NOT NULL,
    pdf_kind text,
    source text NOT NULL,
    environment text NOT NULL,
    establishment_id uuid NOT NULL,
    competence text NOT NULL,
    access_key text,
    origin_kind text,
    origin_id text,
    object_key text NOT NULL,
    content_type text NOT NULL,
    size_bytes integer NOT NULL,
    sha256 text NOT NULL,
    retention_class text NOT NULL,
    retention_policy_version integer NOT NULL,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    CONSTRAINT fiscal_document_files_pkey PRIMARY KEY (id),
    CONSTRAINT fiscal_document_files_object_key_key UNIQUE (object_key),
    CONSTRAINT fiscal_document_files_document_fkey FOREIGN KEY (tenant_id, company_id, document_id) REFERENCES public.fiscal_documents (tenant_id, company_id, id),
    CONSTRAINT fiscal_document_files_event_fkey FOREIGN KEY (tenant_id, company_id, document_id, event_id) REFERENCES public.fiscal_document_events (tenant_id, company_id, document_id, id),
    CONSTRAINT fiscal_document_files_establishment_fkey FOREIGN KEY (tenant_key, company_key, establishment_id) REFERENCES public.company_establishments (tenant_id, company_id, id),
    CONSTRAINT fiscal_document_files_policy_fkey FOREIGN KEY (retention_class, retention_policy_version) REFERENCES public.privacy_retention_policies (policy_class, version),
    CONSTRAINT fiscal_document_files_kind_check CHECK (kind = ANY (ARRAY['xml_autorizado'::text, 'xml_evento'::text, 'xml_recebido'::text, 'pdf'::text])),
    CONSTRAINT fiscal_document_files_pdf_kind_check CHECK ((pdf_kind IS NULL) OR (pdf_kind = ANY (ARRAY['danfe'::text, 'danfce'::text, 'danfse'::text, 'dacte'::text, 'damdfe'::text, 'dace'::text, 'danfe_com'::text, 'danfgas'::text]))),
    CONSTRAINT fiscal_document_files_source_check CHECK (source = ANY (ARRAY['focus_nfe'::text, 'open_notas_br'::text])),
    CONSTRAINT fiscal_document_files_environment_check CHECK (environment = ANY (ARRAY['simulacao'::text, 'homologacao'::text, 'producao'::text])),
    CONSTRAINT fiscal_document_files_target_check CHECK (((document_id IS NOT NULL) <> (received_id IS NOT NULL))
      AND ((kind = 'xml_recebido'::text) = (received_id IS NOT NULL))
      AND ((kind = 'xml_evento'::text) = (event_id IS NOT NULL))
      AND ((kind = 'pdf'::text) = (pdf_kind IS NOT NULL))
      AND ((document_id IS NULL) OR ((origin_kind IS NOT NULL) AND (origin_id IS NOT NULL)))),
    CONSTRAINT fiscal_document_files_content_check CHECK ((((kind = 'pdf'::text) AND (content_type = 'application/pdf'::text))
        OR ((kind <> 'pdf'::text) AND (content_type = 'application/xml'::text)))
      AND (size_bytes BETWEEN 1 AND 10485760)
      AND ((kind = 'pdf'::text) OR (size_bytes <= 1048576))),
    CONSTRAINT fiscal_document_files_sha256_check CHECK (sha256 ~ '^[0-9a-f]{64}$'::text),
    CONSTRAINT fiscal_document_files_object_key_check CHECK ((object_key ~ '^fiscal/[A-Za-z0-9_-]{1,64}/[A-Za-z0-9_-]{1,64}/[0-9]{4}-[0-9]{2}/[A-Za-z0-9_-]{1,200}\.(xml|pdf)$'::text)),
    CONSTRAINT fiscal_document_files_competence_check CHECK (competence ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'::text),
    CONSTRAINT fiscal_document_files_access_key_check CHECK ((access_key IS NULL) OR (access_key ~ '^[0-9A-Z]{44,50}$'::text)),
    CONSTRAINT fiscal_document_files_retention_check CHECK (retention_class = 'nota_fiscal'::text),
    CONSTRAINT fiscal_document_files_actor_check CHECK (pg_catalog.char_length(pg_catalog.btrim(created_by)) BETWEEN 1 AND 200)
);

COMMENT ON TABLE public.fiscal_document_files IS
  'F4-G1: arquivo fiscal SÓ-INSERÇÃO guardado pelo DZ23 (XML autorizado, XML de eventos, XML recebido e PDF), com sha256 e a classe de guarda nota_fiscal da matriz. Nunca guarda segredo; o conteúdo fica no armazenamento (object_key).';
COMMENT ON COLUMN public.fiscal_document_files.retention_policy_version IS
  'F4-G1: versão da política nota_fiscal (privacy_retention_policies) vigente na gravação; o prazo segue PEND-07/PEND-32 (a validar → nunca expira).';

CREATE UNIQUE INDEX fiscal_document_files_document_key ON public.fiscal_document_files USING btree (tenant_id, company_id, document_id, kind, COALESCE(event_id, '00000000-0000-0000-0000-000000000000'::uuid), sha256)
  WHERE (document_id IS NOT NULL);
CREATE UNIQUE INDEX fiscal_document_files_received_key ON public.fiscal_document_files USING btree (tenant_id, company_id, received_id, kind, sha256)
  WHERE (received_id IS NOT NULL);
CREATE INDEX fiscal_document_files_document_idx ON public.fiscal_document_files USING btree (tenant_id, company_id, document_id, created_at);
CREATE INDEX fiscal_document_files_sha256_idx ON public.fiscal_document_files USING btree (tenant_id, company_id, sha256);
CREATE INDEX fiscal_document_files_competence_idx ON public.fiscal_document_files USING btree (tenant_id, company_id, establishment_id, competence);

-- 3. Carimbo pela nota (SECURITY INVOKER: lê a nota pela RLS de quem grava) ------------------------------------------
CREATE FUNCTION dz23_private.f4_fiscal_file_stamp() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $stamp$
DECLARE
  v_document record;
  v_version integer;
BEGIN
  SELECT p.version INTO v_version FROM public.privacy_retention_policies AS p
   WHERE p.policy_class = 'nota_fiscal' ORDER BY p.version DESC LIMIT 1;
  IF v_version IS NULL THEN
    RAISE EXCEPTION 'FISCAL_FILE_RETENTION_POLICY_MISSING' USING ERRCODE = '23514', HINT = 'DZ23_FISCAL_FILE_RETENTION_POLICY_MISSING',
      DETAIL = 'A classe nota_fiscal precisa estar na matriz de guarda.';
  END IF;
  NEW.retention_class := 'nota_fiscal';
  NEW.retention_policy_version := v_version;
  NEW.created_at := pg_catalog.now();

  IF NEW.document_id IS NOT NULL THEN
    SELECT d.type, d.model_version, d.canonical_status, d.environment, d.provider_id, d.establishment_id, d.access_key, d.origin_kind, d.origin_id, d.fact_date
      INTO v_document
      FROM public.fiscal_documents AS d
     WHERE d.tenant_id = NEW.tenant_id AND d.company_id = NEW.company_id AND d.id = NEW.document_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'FISCAL_FILE_DOCUMENT_NOT_FOUND' USING ERRCODE = '23503', HINT = 'DZ23_FISCAL_FILE_DOCUMENT_NOT_FOUND',
        DETAIL = 'O arquivo fiscal se liga a uma nota v2 desta empresa.';
    END IF;
    IF v_document.model_version <> 2 THEN
      RAISE EXCEPTION 'FISCAL_FILE_DOCUMENT_NOT_FOUND' USING ERRCODE = '23503', HINT = 'DZ23_FISCAL_FILE_DOCUMENT_NOT_FOUND',
        DETAIL = 'O caminho antigo (model_version 1) não guarda arquivo aqui; só nota v2.';
    END IF;
    IF NEW.kind = ANY (ARRAY['xml_autorizado', 'pdf'])
       AND NOT (v_document.canonical_status = ANY (ARRAY['autorizada', 'cancelamento_pendente', 'cancelada'])) THEN
      RAISE EXCEPTION 'FISCAL_FILE_DOCUMENT_NOT_AUTHORIZED' USING ERRCODE = '23514', HINT = 'DZ23_FISCAL_FILE_DOCUMENT_NOT_AUTHORIZED',
        DETAIL = pg_catalog.format('XML autorizado e PDF só de nota autorizada (a nota está %s).', v_document.canonical_status);
    END IF;
    IF NEW.source IS DISTINCT FROM v_document.provider_id THEN
      RAISE EXCEPTION 'FISCAL_FILE_SOURCE_MISMATCH' USING ERRCODE = '23514', HINT = 'DZ23_FISCAL_FILE_SOURCE_MISMATCH',
        DETAIL = 'O arquivo vem do emissor que emitiu a nota.';
    END IF;
    NEW.establishment_id := v_document.establishment_id;
    NEW.environment := v_document.environment;
    NEW.access_key := v_document.access_key;
    NEW.origin_kind := v_document.origin_kind;
    NEW.origin_id := v_document.origin_id;
    NEW.competence := pg_catalog.to_char(v_document.fact_date, 'YYYY-MM');
    IF NEW.kind = 'pdf' THEN
      NEW.pdf_kind := CASE v_document.type
        WHEN 'nfe' THEN 'danfe'
        WHEN 'nfce' THEN 'danfce'
        WHEN 'nfse' THEN 'danfse'
        WHEN 'nfse_nacional' THEN 'danfse'
        WHEN 'cte' THEN 'dacte'
        WHEN 'cteos' THEN 'dacte'
        WHEN 'cte_simplificado' THEN 'dacte'
        WHEN 'mdfe' THEN 'damdfe'
        WHEN 'dce' THEN 'dace'
        WHEN 'nfcom' THEN 'danfe_com'
        WHEN 'nfgas' THEN 'danfgas'
      END;
    ELSE
      NEW.pdf_kind := NULL;
    END IF;
  END IF;
  RETURN NEW;
END;
$stamp$;
ALTER FUNCTION dz23_private.f4_fiscal_file_stamp() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_fiscal_file_stamp() FROM PUBLIC;

CREATE TRIGGER trg_fiscal_document_files_stamp BEFORE INSERT ON public.fiscal_document_files FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_file_stamp();
CREATE TRIGGER trg_fiscal_document_files_append_only BEFORE UPDATE OR DELETE ON public.fiscal_document_files FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_fiscal_document_files_no_truncate BEFORE TRUNCATE ON public.fiscal_document_files FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();

-- 4. RLS e privilégios -------------------------------------------------------------------------------------------------
ALTER TABLE public.fiscal_document_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fiscal_document_files FORCE ROW LEVEL SECURITY;
CREATE POLICY fiscal_document_files_app_select ON public.fiscal_document_files FOR SELECT TO dz23_app
  USING (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_document_files_app_insert ON public.fiscal_document_files FOR INSERT TO dz23_app
  WITH CHECK (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_document_files_migrator ON public.fiscal_document_files TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Os privilégios padrão do esquema dão SELECT/INSERT/UPDATE/DELETE a dz23_app em tabela nova: tira tudo antes do GRANT.
REVOKE ALL ON TABLE public.fiscal_document_files FROM PUBLIC;
REVOKE ALL ON TABLE public.fiscal_document_files FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.fiscal_document_files TO dz23_app;

-- 5. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ---------------------------------------------
DO $f4g1_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_role text;
  v_name text;
  v_policies constant text[] := ARRAY['fiscal_document_files_app_select', 'fiscal_document_files_app_insert', 'fiscal_document_files_migrator'];
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c
                  WHERE c.oid = 'public.fiscal_document_files'::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
    RAISE EXCEPTION 'DZ23_F4_ARQUIVO_FISCAL_RLS_MISSING';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p
       WHERE p.polrelid = 'public.fiscal_document_files'::pg_catalog.regclass AND p.polname = ANY (v_policies)) <> pg_catalog.cardinality(v_policies)
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS p
                 WHERE p.polrelid = 'public.fiscal_document_files'::pg_catalog.regclass AND NOT (p.polname = ANY (v_policies))) THEN
    RAISE EXCEPTION 'DZ23_F4_ARQUIVO_FISCAL_POLICY_MISSING';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_table_privilege(v_role, 'public.fiscal_document_files', 'UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR (v_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(v_role, 'public.fiscal_document_files', 'SELECT,INSERT,UPDATE,REFERENCES')) THEN
      RAISE EXCEPTION 'DZ23_F4_ARQUIVO_FISCAL_PRIVILEGE:%', v_role;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.fiscal_document_files', 'SELECT,INSERT') THEN
    RAISE EXCEPTION 'DZ23_F4_ARQUIVO_FISCAL_PRIVILEGE:dz23_app:select-insert';
  END IF;

  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
       WHERE NOT t.tgisinternal AND t.tgenabled <> 'D' AND t.tgrelid = 'public.fiscal_document_files'::pg_catalog.regclass
         AND t.tgname IN ('trg_fiscal_document_files_stamp', 'trg_fiscal_document_files_append_only', 'trg_fiscal_document_files_no_truncate')) <> 3 THEN
    RAISE EXCEPTION 'DZ23_F4_ARQUIVO_FISCAL_TRIGGER_MISSING';
  END IF;

  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_index AS i JOIN pg_catalog.pg_class AS c ON c.oid = i.indexrelid
       WHERE c.relname IN ('fiscal_document_files_document_key', 'fiscal_document_files_received_key') AND i.indisunique AND i.indpred IS NOT NULL) <> 2 THEN
    RAISE EXCEPTION 'DZ23_F4_ARQUIVO_FISCAL_INDEX_MISSING';
  END IF;

  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_constraint AS k
       WHERE k.conrelid = 'public.fiscal_document_files'::pg_catalog.regclass AND k.contype = 'f') <> 4
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint AS k
                     WHERE k.conrelid = 'public.fiscal_document_events'::pg_catalog.regclass AND k.conname = 'fiscal_document_events_document_event_key') THEN
    RAISE EXCEPTION 'DZ23_F4_ARQUIVO_FISCAL_FK_MISSING';
  END IF;

  -- Função: dono dz23_migrator, search_path fixo, NÃO SECURITY DEFINER, nada para PUBLIC nem para outro papel.
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc AS p
     WHERE p.oid = 'dz23_private.f4_fiscal_file_stamp()'::pg_catalog.regprocedure AND p.proowner = v_migrator AND NOT p.prosecdef
       AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig))
     OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc AS p
     WHERE p.oid = 'dz23_private.f4_fiscal_file_stamp()'::pg_catalog.regprocedure
       AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee <> p.proowner))) THEN
    RAISE EXCEPTION 'DZ23_F4_ARQUIVO_FISCAL_FUNCTION_UNSAFE';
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
    RAISE EXCEPTION 'DZ23_F4_ARQUIVO_FISCAL_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f4g1_check$;

SET LOCAL search_path TO DEFAULT;
