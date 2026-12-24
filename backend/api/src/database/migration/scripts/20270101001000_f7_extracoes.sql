-- F7-C4 (REQ-F7-015, 017, 018 e 065; ADR-0010 §4.3): leitura de arquivo com conferência. Roda na transação do motor, como dz23_migrator.
--
--   sofia_extractions   uma linha por arquivo enviado. Guarda o que foi lido até a pessoa decidir; ao confirmar, recusar ou falhar, os
--                       trechos somem (o banco confere). O mesmo arquivo vive uma vez por empresa enquanto não for recusado nem falhar.
--                       Confirmada aponta para o título criado, da mesma empresa. Estado final não muda. O dz23_app não apaga.
--
-- Travas: só cria tabela nova; a chave estrangeira toma trava curta em fin_documents.
-- Reversão manual: scripts/down/20270101001000_f7_extracoes.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f7c4_role$
DECLARE
  v_name text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_EXTRACOES_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH v_name IN ARRAY ARRAY['fin_documents', 'fin_document_attachments', 'fiscal_received_documents'] LOOP
    IF pg_catalog.to_regclass('public.' || v_name) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F7_EXTRACOES_DEPENDENCY_MISSING:%', v_name;
    END IF;
  END LOOP;
END
$f7c4_role$;

CREATE TABLE public.sofia_extractions (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    status text DEFAULT 'lendo'::text NOT NULL,
    attempt integer DEFAULT 1 NOT NULL,
    document_kind text,
    media_type text NOT NULL,
    sha256 text NOT NULL,
    size_bytes integer NOT NULL,
    storage_key text NOT NULL,
    file_name text NOT NULL,
    reader text,
    fields jsonb DEFAULT '[]'::jsonb NOT NULL,
    installments jsonb DEFAULT '[]'::jsonb NOT NULL,
    message_code text,
    document_id uuid,
    document_refs text[] DEFAULT ARRAY[]::text[] NOT NULL,
    preview_hash text,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    concluded_by text,
    concluded_at timestamp with time zone,
    CONSTRAINT sofia_extractions_pkey PRIMARY KEY (id),
    CONSTRAINT sofia_extractions_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT sofia_extractions_storage_key_key UNIQUE (tenant_id, company_id, storage_key),
    CONSTRAINT sofia_extractions_document_fkey FOREIGN KEY (tenant_id, company_id, document_id) REFERENCES public.fin_documents(tenant_id, company_id, id),
    CONSTRAINT sofia_extractions_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT sofia_extractions_status_check CHECK (status = ANY (ARRAY['lendo'::text, 'aguardando_conferencia'::text, 'confirmada'::text, 'recusada'::text, 'falhou'::text])),
    CONSTRAINT sofia_extractions_attempt_check CHECK (attempt >= 1),
    CONSTRAINT sofia_extractions_document_kind_check CHECK (document_kind IS NULL OR document_kind = ANY (ARRAY['nota_ou_recibo'::text, 'contrato'::text, 'pedido_ou_orcamento'::text,
      'boleto'::text, 'comprovante'::text, 'extrato'::text, 'cartao'::text, 'cheque'::text])),
    CONSTRAINT sofia_extractions_media_type_check CHECK (media_type = ANY (ARRAY['application/pdf'::text, 'application/xml'::text, 'image/png'::text, 'image/jpeg'::text,
      'audio/ogg'::text, 'audio/mpeg'::text, 'audio/mp4'::text])),
    CONSTRAINT sofia_extractions_sha256_check CHECK (sha256 ~ '^[0-9a-f]{64}$'::text),
    CONSTRAINT sofia_extractions_size_check CHECK (size_bytes BETWEEN 1 AND 10485760),
    CONSTRAINT sofia_extractions_file_check CHECK (pg_catalog.char_length(storage_key) BETWEEN 1 AND 500 AND pg_catalog.char_length(file_name) BETWEEN 1 AND 255),
    CONSTRAINT sofia_extractions_reader_check CHECK (reader IS NULL OR reader = ANY (ARRAY['xml_nota'::text, 'pdf_texto'::text, 'simulador'::text, 'provedor'::text])),
    CONSTRAINT sofia_extractions_reading_check CHECK (pg_catalog.jsonb_typeof(fields) = 'array'::text AND pg_catalog.jsonb_typeof(installments) = 'array'::text),
    CONSTRAINT sofia_extractions_message_check CHECK (message_code IS NULL OR message_code ~ '^[A-Za-z_]{1,60}$'::text),
    CONSTRAINT sofia_extractions_preview_check CHECK (preview_hash IS NULL OR preview_hash ~ '^[0-9a-f]{64}$'::text),
    -- Só a confirmada tem título, e toda confirmada tem.
    CONSTRAINT sofia_extractions_title_check CHECK ((status = 'confirmada'::text) = (document_id IS NOT NULL) AND (status = 'confirmada'::text) = (preview_hash IS NOT NULL)),
    CONSTRAINT sofia_extractions_concluded_check CHECK ((status = ANY (ARRAY['confirmada'::text, 'recusada'::text])) = (concluded_by IS NOT NULL)
      AND (concluded_by IS NULL) = (concluded_at IS NULL)),
    -- Trecho de documento só fica enquanto a pessoa não decidiu.
    CONSTRAINT sofia_extractions_privacy_check CHECK (status = 'aguardando_conferencia'::text OR (fields = '[]'::jsonb AND installments = '[]'::jsonb)),
    CONSTRAINT sofia_extractions_author_check CHECK (pg_catalog.btrim(created_by) <> ''::text AND pg_catalog.char_length(created_by) <= 200
      AND (concluded_by IS NULL OR (pg_catalog.btrim(concluded_by) <> ''::text AND pg_catalog.char_length(concluded_by) <= 200)))
);
COMMENT ON TABLE public.sofia_extractions IS 'F7-C4: arquivo lido para conferência. Trechos só enquanto aguarda a pessoa; confirmada aponta para o título criado.';
CREATE UNIQUE INDEX uq_sofia_extractions_live_file ON public.sofia_extractions USING btree (tenant_id, company_id, sha256)
  WHERE status IN ('lendo', 'aguardando_conferencia', 'confirmada');
CREATE UNIQUE INDEX uq_sofia_extractions_document ON public.sofia_extractions USING btree (tenant_id, company_id, document_id) WHERE document_id IS NOT NULL;
CREATE INDEX idx_sofia_extractions_status_age ON public.sofia_extractions USING btree (tenant_id, company_id, status, updated_at);
CREATE INDEX idx_sofia_extractions_refs ON public.sofia_extractions USING gin (document_refs);

CREATE FUNCTION dz23_private.sofia_extractions_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'lendo' THEN
      RAISE EXCEPTION 'SOFIA_EXTRACTION_START_INVALID' USING ERRCODE = '23514', DETAIL = 'A leitura começa em lendo.';
    END IF;
    RETURN NEW;
  END IF;
  IF NOT (
    (OLD.status = 'lendo' AND NEW.status IN ('lendo', 'aguardando_conferencia', 'falhou'))
    OR (OLD.status = 'aguardando_conferencia' AND NEW.status IN ('confirmada', 'recusada'))
  ) THEN
    RAISE EXCEPTION 'SOFIA_EXTRACTION_TRANSITION_INVALID' USING ERRCODE = '23514', DETAIL = 'Leitura concluída não muda.';
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.sofia_extractions_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.sofia_extractions_guard() FROM PUBLIC;
CREATE TRIGGER trg_sofia_extractions_guard BEFORE INSERT OR UPDATE ON public.sofia_extractions
  FOR EACH ROW EXECUTE FUNCTION dz23_private.sofia_extractions_guard();

ALTER TABLE public.sofia_extractions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sofia_extractions FORCE ROW LEVEL SECURITY;
CREATE POLICY sofia_extractions_app_select ON public.sofia_extractions FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY sofia_extractions_app_insert ON public.sofia_extractions FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY sofia_extractions_app_update ON public.sofia_extractions FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY sofia_extractions_migrator ON public.sofia_extractions TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Os privilégios padrão do esquema dão tudo ao dz23_app em tabela nova: tira antes do mínimo.
REVOKE ALL ON TABLE public.sofia_extractions FROM PUBLIC;
REVOKE ALL ON TABLE public.sofia_extractions FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.sofia_extractions TO dz23_app;
GRANT UPDATE (status, attempt, reader, fields, installments, message_code, document_id, document_refs, preview_hash, updated_at, concluded_by, concluded_at) ON TABLE public.sofia_extractions TO dz23_app;

-- Conferência final: qualquer desvio desfaz a migração inteira.
DO $f7c4_check$
DECLARE
  v_name text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c WHERE c.oid = 'public.sofia_extractions'::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
    RAISE EXCEPTION 'DZ23_F7_EXTRACOES_RLS_MISSING';
  END IF;
  FOREACH v_name IN ARRAY ARRAY['UPDATE', 'DELETE', 'TRUNCATE'] LOOP
    IF pg_catalog.has_table_privilege('dz23_app', 'public.sofia_extractions', v_name) THEN
      RAISE EXCEPTION 'DZ23_F7_EXTRACOES_PRIVILEGE:%', v_name;
    END IF;
  END LOOP;
  FOREACH v_name IN ARRAY ARRAY['id', 'tenant_id', 'company_id', 'sha256', 'media_type', 'size_bytes', 'storage_key', 'file_name', 'document_kind', 'created_by', 'created_at'] LOOP
    IF pg_catalog.has_column_privilege('dz23_app', 'public.sofia_extractions', v_name, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F7_EXTRACOES_PRIVILEGE:%:UPDATE', v_name;
    END IF;
  END LOOP;
  FOREACH v_name IN ARRAY ARRAY['dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_table_privilege(v_name, 'public.sofia_extractions', 'SELECT')
      OR pg_catalog.has_table_privilege(v_name, 'public.sofia_extractions', 'INSERT')
      OR pg_catalog.has_table_privilege(v_name, 'public.sofia_extractions', 'UPDATE')
      OR pg_catalog.has_table_privilege(v_name, 'public.sofia_extractions', 'DELETE') THEN
      RAISE EXCEPTION 'DZ23_F7_EXTRACOES_PRIVILEGE:%', v_name;
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t WHERE t.tgrelid = 'public.sofia_extractions'::pg_catalog.regclass AND NOT t.tgisinternal AND t.tgenabled <> 'D'
       AND t.tgname = 'trg_sofia_extractions_guard') THEN
    RAISE EXCEPTION 'DZ23_F7_EXTRACOES_TRIGGER_MISSING';
  END IF;
END
$f7c4_check$;

SET LOCAL search_path TO DEFAULT;
