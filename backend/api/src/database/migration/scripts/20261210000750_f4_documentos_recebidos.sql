-- F4-F1 (REQ-F4-012; adendo DEC-69 REQ-F4-117): notas RECEBIDAS pela distribuição DF-e (NF-e, CT-e como tomador e NFS-e
-- tomada), capturadas do open_notas_br (GET /v2/recebidos, ONB-220 a 224) com cursor por estabelecimento. Migração para
-- a frente; roda na transação do motor, como dz23_migrator. Cria 2 tabelas, 2 funções de gatilho (SECURITY INVOKER) e
-- 2 gatilhos; acrescenta 1 FK em public.fiscal_document_files (G1). Não apaga nem muda dado.
--
-- 1. public.fiscal_received_documents: uma linha por chave por empresa (UNIQUE tenant, empresa, chave) — replay não
--    duplica. Estabelecimento DESTINATÁRIO (FK composta; filial filtrada pelo CNPJ do destinatário no serviço, porque o
--    ONB-220 ainda não filtra por estabelecimento), emitente (CNPJ/nome), valor em centavos, emissão, modelo, situação no
--    emissor, resumo × completo, manifestação e prazo (o que o emissor informa; a F2 manifesta), XML completo baixado
--    sim/não e a conta a pagar lançada (FK para fin_documents). A ligação com a importação de produtos do caminho antigo
--    é pela chave (fiscal_received_product_imports tem UNIQUE tenant, empresa, chave). A chave, o modelo, o emitente, o
--    estabelecimento, o emissor e o ambiente nunca mudam: o app só tem UPDATE nas colunas que mudam; o gatilho de guarda
--    recusa "desbaixar" o XML e desligar a conta a pagar. Sem DELETE para o app.
-- 2. public.fiscal_received_cursors: cursor opaco por estabelecimento e emissor; última consulta, próxima permitida
--    (intervalo mínimo: 1 hora quando não há mais documento, NT 2015.002 v1.03 §3.5), lacunas e o último código de erro.
--    Sem DELETE para o app.
-- 3. Liga o arquivo fiscal da G1: FK (tenant, empresa, received_id) de public.fiscal_document_files e o gatilho
--    dz23_private.f4_fiscal_received_file_stamp (BEFORE INSERT, SECURITY INVOKER, lê o recebido pela RLS de quem grava):
--    o RECEBIDO manda — estabelecimento, ambiente, chave, competência; o emissor do arquivo é o da captura. Dispara antes
--    do carimbo da G1 (ordem alfabética), que só põe a guarda e o instante.
-- 4. RLS ENABLE + FORCE por dz23.tenant_id/dz23.company_id; dz23_app: SELECT, INSERT e UPDATE de colunas.
-- Bloco final (falha fechada): RLS, políticas, privilégios, gatilhos, FK e as funções (dono, search_path, ACL).
--
-- Nenhuma função desta migração é SECURITY DEFINER. lock_timeout curto (a FK nova pega trava por instantes).
-- Reversão manual: scripts/down/20261210000750_f4_documentos_recebidos.sql (recusa com recebido gravado).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4f1_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_DOCUMENTOS_RECEBIDOS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.fiscal_document_files', 'public.company_establishments', 'public.fin_documents',
                                    'public.fiscal_received_product_imports'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F4_DOCUMENTOS_RECEBIDOS_DEPENDENCY_MISSING:%', dependency
        USING HINT = 'As migrações até a 20261210000600 (arquivo fiscal) precisam estar aplicadas.';
    END IF;
  END LOOP;
END
$f4f1_role$;

-- 1. Notas recebidas -------------------------------------------------------------------------------------------------
CREATE TABLE public.fiscal_received_documents (
    id uuid NOT NULL,
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL,
    tenant_key text GENERATED ALWAYS AS ((tenant_id)::text) STORED,
    company_key text GENERATED ALWAYS AS ((company_id)::text) STORED,
    establishment_id uuid NOT NULL,
    provider_id text NOT NULL,
    environment text NOT NULL,
    model text NOT NULL,
    access_key text NOT NULL,
    nsu text,
    issuer_cnpj text NOT NULL,
    issuer_name text,
    recipient_cnpj text,
    total_cents bigint,
    issued_at timestamp with time zone,
    provider_status text NOT NULL,
    payload_kind text NOT NULL,
    manifestation_status text DEFAULT 'sem_manifestacao'::text NOT NULL,
    manifestation_deadline date,
    xml_downloaded boolean DEFAULT false NOT NULL,
    payable_document_id uuid,
    first_seen_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    last_seen_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_by text,
    CONSTRAINT fiscal_received_documents_pkey PRIMARY KEY (id),
    CONSTRAINT fiscal_received_documents_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fiscal_received_documents_access_key_key UNIQUE (tenant_id, company_id, access_key),
    CONSTRAINT fiscal_received_documents_establishment_fkey FOREIGN KEY (tenant_key, company_key, establishment_id) REFERENCES public.company_establishments (tenant_id, company_id, id),
    CONSTRAINT fiscal_received_documents_payable_fkey FOREIGN KEY (tenant_key, company_key, payable_document_id) REFERENCES public.fin_documents (tenant_id, company_id, id),
    CONSTRAINT fiscal_received_documents_provider_check CHECK (provider_id = ANY (ARRAY['focus_nfe'::text, 'open_notas_br'::text])),
    CONSTRAINT fiscal_received_documents_environment_check CHECK (environment = ANY (ARRAY['simulacao'::text, 'homologacao'::text, 'producao'::text])),
    CONSTRAINT fiscal_received_documents_model_check CHECK (model = ANY (ARRAY['nfe'::text, 'cte'::text, 'nfse_nacional'::text])),
    CONSTRAINT fiscal_received_documents_provider_status_check CHECK (provider_status = ANY (ARRAY['autorizada'::text, 'cancelada'::text, 'denegada'::text, 'desconhecida'::text])),
    CONSTRAINT fiscal_received_documents_payload_kind_check CHECK (payload_kind = ANY (ARRAY['resumo'::text, 'completo'::text])),
    CONSTRAINT fiscal_received_documents_manifestation_check CHECK (manifestation_status = ANY (ARRAY['sem_manifestacao'::text, 'ciencia'::text, 'confirmacao'::text, 'desconhecimento'::text, 'nao_realizada'::text])),
    CONSTRAINT fiscal_received_documents_access_key_check CHECK (((model = ANY (ARRAY['nfe'::text, 'cte'::text])) AND (access_key ~ '^[0-9]{6}[0-9A-Z]{12}[0-9]{26}$'::text))
      OR ((model = 'nfse_nacional'::text) AND (access_key ~ '^[0-9A-Z]{50}$'::text))),
    CONSTRAINT fiscal_received_documents_nsu_check CHECK ((nsu IS NULL) OR (nsu ~ '^[0-9]{1,20}$'::text)),
    CONSTRAINT fiscal_received_documents_issuer_check CHECK ((issuer_cnpj ~ '^([0-9]{11}|[0-9A-Z]{12}[0-9]{2})$'::text)
      AND ((issuer_name IS NULL) OR ((pg_catalog.btrim(issuer_name) <> ''::text) AND (pg_catalog.char_length(issuer_name) <= 200)))),
    CONSTRAINT fiscal_received_documents_recipient_check CHECK ((recipient_cnpj IS NULL) OR (recipient_cnpj ~ '^([0-9]{11}|[0-9A-Z]{12}[0-9]{2})$'::text)),
    CONSTRAINT fiscal_received_documents_total_check CHECK ((total_cents IS NULL) OR (total_cents BETWEEN 0 AND 9007199254740991)),
    CONSTRAINT fiscal_received_documents_actor_check CHECK ((pg_catalog.char_length(pg_catalog.btrim(created_by)) BETWEEN 1 AND 200)
      AND ((updated_by IS NULL) OR (pg_catalog.char_length(pg_catalog.btrim(updated_by)) BETWEEN 1 AND 200)))
);

COMMENT ON TABLE public.fiscal_received_documents IS
  'F4-F1: notas recebidas pela distribuição DF-e (open_notas_br), uma por chave por empresa, no estabelecimento destinatário. A chave, o modelo, o emitente, o estabelecimento, o emissor e o ambiente nunca mudam; sem DELETE. Manifestar é a F2.';

CREATE INDEX fiscal_received_documents_list_idx ON public.fiscal_received_documents USING btree (tenant_id, company_id, issued_at DESC, id);
CREATE INDEX fiscal_received_documents_establishment_idx ON public.fiscal_received_documents USING btree (tenant_id, company_id, establishment_id, first_seen_at);
CREATE INDEX fiscal_received_documents_to_manifest_idx ON public.fiscal_received_documents USING btree (tenant_id, company_id, manifestation_deadline)
  WHERE ((model = 'nfe'::text) AND (provider_status = 'autorizada'::text) AND (manifestation_status = ANY (ARRAY['sem_manifestacao'::text, 'ciencia'::text])));
CREATE INDEX fiscal_received_documents_xml_pending_idx ON public.fiscal_received_documents USING btree (tenant_id, company_id, establishment_id)
  WHERE ((payload_kind = 'completo'::text) AND (NOT xml_downloaded));

-- Guarda das colunas que só andam para a frente (o UPDATE de coluna já impede mudar chave, modelo, emitente...).
CREATE FUNCTION dz23_private.f4_fiscal_received_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF OLD.xml_downloaded AND NOT NEW.xml_downloaded THEN
    RAISE EXCEPTION 'FISCAL_RECEIVED_IMMUTABLE' USING ERRCODE = '23514', HINT = 'DZ23_FISCAL_RECEIVED_IMMUTABLE',
      DETAIL = 'O XML completo guardado não volta a "não baixado".';
  END IF;
  IF OLD.payload_kind = 'completo' AND NEW.payload_kind <> 'completo' THEN
    RAISE EXCEPTION 'FISCAL_RECEIVED_IMMUTABLE' USING ERRCODE = '23514', HINT = 'DZ23_FISCAL_RECEIVED_IMMUTABLE',
      DETAIL = 'Recebido completo não volta a resumo.';
  END IF;
  IF OLD.payable_document_id IS NOT NULL AND NEW.payable_document_id IS DISTINCT FROM OLD.payable_document_id THEN
    RAISE EXCEPTION 'FISCAL_RECEIVED_IMMUTABLE' USING ERRCODE = '23514', HINT = 'DZ23_FISCAL_RECEIVED_IMMUTABLE',
      DETAIL = 'A conta a pagar lançada a partir da nota recebida não é trocada.';
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.f4_fiscal_received_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_fiscal_received_guard() FROM PUBLIC;

CREATE TRIGGER trg_fiscal_received_documents_guard BEFORE UPDATE ON public.fiscal_received_documents FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_received_guard();

-- 2. Cursores --------------------------------------------------------------------------------------------------------
CREATE TABLE public.fiscal_received_cursors (
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL,
    tenant_key text GENERATED ALWAYS AS ((tenant_id)::text) STORED,
    company_key text GENERATED ALWAYS AS ((company_id)::text) STORED,
    establishment_id uuid NOT NULL,
    provider_id text NOT NULL,
    cursor text,
    last_checked_at timestamp with time zone,
    next_allowed_at timestamp with time zone,
    complete boolean DEFAULT false NOT NULL,
    gap_count integer DEFAULT 0 NOT NULL,
    last_error_code text,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    CONSTRAINT fiscal_received_cursors_pkey PRIMARY KEY (tenant_id, company_id, establishment_id, provider_id),
    CONSTRAINT fiscal_received_cursors_establishment_fkey FOREIGN KEY (tenant_key, company_key, establishment_id) REFERENCES public.company_establishments (tenant_id, company_id, id),
    CONSTRAINT fiscal_received_cursors_provider_check CHECK (provider_id = ANY (ARRAY['focus_nfe'::text, 'open_notas_br'::text])),
    CONSTRAINT fiscal_received_cursors_cursor_check CHECK ((cursor IS NULL) OR (cursor ~ '^[A-Za-z0-9._~=-]{1,200}$'::text)),
    CONSTRAINT fiscal_received_cursors_gap_check CHECK (gap_count >= 0),
    CONSTRAINT fiscal_received_cursors_error_check CHECK ((last_error_code IS NULL) OR (last_error_code ~ '^[A-Z0-9_]{1,80}$'::text))
);

COMMENT ON TABLE public.fiscal_received_cursors IS
  'F4-F1: cursor da distribuição DF-e por estabelecimento e emissor. Só avança depois de gravar a página; next_allowed_at segura o intervalo mínimo da fonte (NT 2015.002 v1.03 §3.5).';

-- 3. Arquivo fiscal (G1): o XML recebido se liga ao recebido DESTA empresa ---------------------------------------------
ALTER TABLE public.fiscal_document_files
    ADD CONSTRAINT fiscal_document_files_received_fkey FOREIGN KEY (tenant_id, company_id, received_id) REFERENCES public.fiscal_received_documents (tenant_id, company_id, id);

CREATE FUNCTION dz23_private.f4_fiscal_received_file_stamp() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $stamp$
DECLARE
  v_received record;
BEGIN
  IF NEW.received_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT r.provider_id, r.environment, r.establishment_id, r.access_key, r.issued_at, r.first_seen_at
    INTO v_received
    FROM public.fiscal_received_documents AS r
   WHERE r.tenant_id = NEW.tenant_id AND r.company_id = NEW.company_id AND r.id = NEW.received_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'FISCAL_FILE_RECEIVED_NOT_FOUND' USING ERRCODE = '23503', HINT = 'DZ23_FISCAL_FILE_RECEIVED_NOT_FOUND',
      DETAIL = 'O XML recebido se liga a uma nota recebida desta empresa.';
  END IF;
  IF NEW.source IS DISTINCT FROM v_received.provider_id THEN
    RAISE EXCEPTION 'FISCAL_FILE_SOURCE_MISMATCH' USING ERRCODE = '23514', HINT = 'DZ23_FISCAL_FILE_SOURCE_MISMATCH',
      DETAIL = 'O XML recebido vem do emissor que entregou a nota recebida.';
  END IF;
  NEW.establishment_id := v_received.establishment_id;
  NEW.environment := v_received.environment;
  NEW.access_key := v_received.access_key;
  NEW.origin_kind := NULL;
  NEW.origin_id := NULL;
  NEW.pdf_kind := NULL;
  NEW.competence := pg_catalog.to_char(COALESCE(v_received.issued_at, v_received.first_seen_at) AT TIME ZONE 'America/Sao_Paulo', 'YYYY-MM');
  RETURN NEW;
END;
$stamp$;
ALTER FUNCTION dz23_private.f4_fiscal_received_file_stamp() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_fiscal_received_file_stamp() FROM PUBLIC;

CREATE TRIGGER trg_fiscal_document_files_received_stamp BEFORE INSERT ON public.fiscal_document_files FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_received_file_stamp();

-- 4. RLS e privilégios -------------------------------------------------------------------------------------------------
ALTER TABLE public.fiscal_received_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fiscal_received_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY fiscal_received_documents_app_select ON public.fiscal_received_documents FOR SELECT TO dz23_app
  USING (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_received_documents_app_insert ON public.fiscal_received_documents FOR INSERT TO dz23_app
  WITH CHECK (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_received_documents_app_update ON public.fiscal_received_documents FOR UPDATE TO dz23_app
  USING (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_received_documents_migrator ON public.fiscal_received_documents TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.fiscal_received_cursors ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fiscal_received_cursors FORCE ROW LEVEL SECURITY;
CREATE POLICY fiscal_received_cursors_app_select ON public.fiscal_received_cursors FOR SELECT TO dz23_app
  USING (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_received_cursors_app_insert ON public.fiscal_received_cursors FOR INSERT TO dz23_app
  WITH CHECK (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_received_cursors_app_update ON public.fiscal_received_cursors FOR UPDATE TO dz23_app
  USING (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_received_cursors_migrator ON public.fiscal_received_cursors TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Os privilégios padrão do esquema dão SELECT/INSERT/UPDATE/DELETE a dz23_app em tabela nova: tira tudo antes do GRANT.
REVOKE ALL ON TABLE public.fiscal_received_documents FROM PUBLIC;
REVOKE ALL ON TABLE public.fiscal_received_documents FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.fiscal_received_cursors FROM PUBLIC;
REVOKE ALL ON TABLE public.fiscal_received_cursors FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.fiscal_received_documents TO dz23_app;
GRANT UPDATE (nsu, issuer_name, recipient_cnpj, total_cents, issued_at, provider_status, payload_kind, manifestation_status, manifestation_deadline, xml_downloaded, payable_document_id, last_seen_at, updated_at, updated_by) ON TABLE public.fiscal_received_documents TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.fiscal_received_cursors TO dz23_app;
GRANT UPDATE (cursor, last_checked_at, next_allowed_at, complete, gap_count, last_error_code, updated_at) ON TABLE public.fiscal_received_cursors TO dz23_app;

-- 5. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ---------------------------------------------
DO $f4f1_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_role text;
  v_table text;
  v_function text;
  v_name text;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['public.fiscal_received_documents', 'public.fiscal_received_cursors'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c
                    WHERE c.oid = v_table::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F4_DOCUMENTOS_RECEBIDOS_RLS_MISSING:%', v_table;
    END IF;
    IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p WHERE p.polrelid = v_table::pg_catalog.regclass) <> 4 THEN
      RAISE EXCEPTION 'DZ23_F4_DOCUMENTOS_RECEBIDOS_POLICY_MISSING:%', v_table;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(v_role, v_table, 'UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
         OR (v_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(v_role, v_table, 'SELECT,INSERT,UPDATE,REFERENCES')) THEN
        RAISE EXCEPTION 'DZ23_F4_DOCUMENTOS_RECEBIDOS_PRIVILEGE:%:%', v_role, v_table;
      END IF;
    END LOOP;
    IF NOT pg_catalog.has_table_privilege('dz23_app', v_table, 'SELECT,INSERT') THEN
      RAISE EXCEPTION 'DZ23_F4_DOCUMENTOS_RECEBIDOS_PRIVILEGE:dz23_app:select-insert:%', v_table;
    END IF;
  END LOOP;
  -- A chave, o modelo, o emitente, o estabelecimento, o emissor e o ambiente não têm UPDATE para o app.
  FOREACH v_name IN ARRAY ARRAY['access_key', 'model', 'issuer_cnpj', 'establishment_id', 'provider_id', 'environment', 'tenant_id', 'company_id', 'id', 'created_by', 'first_seen_at'] LOOP
    IF pg_catalog.has_column_privilege('dz23_app', 'public.fiscal_received_documents', v_name, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F4_DOCUMENTOS_RECEBIDOS_PRIVILEGE:dz23_app:update:%', v_name;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_column_privilege('dz23_app', 'public.fiscal_received_documents', 'xml_downloaded', 'UPDATE')
     OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.fiscal_received_cursors', 'cursor', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F4_DOCUMENTOS_RECEBIDOS_PRIVILEGE:dz23_app:update-columns';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t
                  WHERE NOT t.tgisinternal AND t.tgenabled <> 'D' AND t.tgrelid = 'public.fiscal_received_documents'::pg_catalog.regclass
                    AND t.tgname = 'trg_fiscal_received_documents_guard')
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t
                     WHERE NOT t.tgisinternal AND t.tgenabled <> 'D' AND t.tgrelid = 'public.fiscal_document_files'::pg_catalog.regclass
                       AND t.tgname = 'trg_fiscal_document_files_received_stamp') THEN
    RAISE EXCEPTION 'DZ23_F4_DOCUMENTOS_RECEBIDOS_TRIGGER_MISSING';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint AS k
                  WHERE k.conrelid = 'public.fiscal_document_files'::pg_catalog.regclass AND k.conname = 'fiscal_document_files_received_fkey' AND k.contype = 'f') THEN
    RAISE EXCEPTION 'DZ23_F4_DOCUMENTOS_RECEBIDOS_FK_MISSING';
  END IF;

  -- Funções: dono dz23_migrator, search_path fixo, NÃO SECURITY DEFINER, nada para PUBLIC nem para outro papel.
  FOREACH v_function IN ARRAY ARRAY['dz23_private.f4_fiscal_received_guard()', 'dz23_private.f4_fiscal_received_file_stamp()'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function::pg_catalog.regprocedure AND p.proowner = v_migrator AND NOT p.prosecdef
         AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig))
       OR EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function::pg_catalog.regprocedure
         AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee <> p.proowner))) THEN
      RAISE EXCEPTION 'DZ23_F4_DOCUMENTOS_RECEBIDOS_FUNCTION_UNSAFE:%', v_function;
    END IF;
  END LOOP;

  -- Dono (proowner) de TODA função SECURITY DEFINER dos esquemas da aplicação: dz23_migrator.
  SELECT pg_catalog.format('%I.%I(%s)', n.nspname, p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid))
    INTO v_name
    FROM pg_catalog.pg_proc AS p
    JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
   WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')
     AND p.proowner IS DISTINCT FROM v_migrator
   LIMIT 1;
  IF v_name IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F4_DOCUMENTOS_RECEBIDOS_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f4f1_check$;

SET LOCAL search_path TO DEFAULT;
