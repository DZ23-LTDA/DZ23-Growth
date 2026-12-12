-- F4-G2 (REQ-F4-016): envio da nota autorizada ao cliente e ao contador e exportação em lote por competência.
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Cria 3 tabelas, 2 funções de gatilho e 6 gatilhos.
-- Não apaga nem muda dado existente.
--
-- 1. public.fiscal_delivery_settings: configuração POR ESTABELECIMENTO do envio automático (ao cliente e ao contador). Tudo
--    DESLIGADO por padrão (sem linha = desligado). Liga-se com `fiscal_setup` aprovar (a rota decide). Cada destinatário guarda
--    DESDE QUANDO está ligado: só nota autorizada depois disso é enviada sozinha (nunca o histórico). O e-mail do contador mora
--    aqui; o banco recusa ligar o envio ao contador sem e-mail. dz23_app: SELECT, INSERT, UPDATE (nunca DELETE).
-- 2. public.fiscal_deliveries (SÓ-INSERÇÃO: UPDATE, DELETE e TRUNCATE recusados até para o dono, pela
--    dz23_private.f4_fiscal_reject_mutation da C1): uma linha por envio (quem pediu, quando, para quem — e-mail MASCARADO e
--    sha256 do endereço, nunca o endereço —, canal, resultado, prazo dos links, arquivos linkados). Reenvio idempotente:
--    chave única (nota, destinatário, chave) e UMA linha automática por (nota, destinatário).
--    O gatilho dz23_private.f4_fiscal_delivery_stamp (SECURITY INVOKER; lê a nota pela RLS de quem grava) carimba pela nota o
--    estabelecimento, o ambiente e se vale como nota fiscal, e RECUSA: envio que saiu (enviado/incerto) de nota não
--    autorizada; envio ao contador de nota de simulação/homologação; arquivo que não é XML autorizado/PDF DA MESMA nota.
-- 3. public.fiscal_batch_exports: fila das exportações por competência (ZIP com XML dos emitidos, dos eventos e dos recebidos +
--    manifesto.csv, gerado pelo worker). Mutável só pela fila: o gatilho dz23_private.f4_fiscal_export_guard fixa o pedido
--    (quem, onde, competência, ambiente, escopo) e só deixa as transições pendente→gerando, gerando→gerando (outro worker
--    assume), gerando→pronta/falhou/pendente; pronta e falhou são finais (a pronta só ganha a data em que o ZIP vencido foi apagado do armazenamento). dz23_app: SELECT, INSERT, UPDATE (nunca DELETE).
-- RLS ENABLE + FORCE por dz23.tenant_id/dz23.company_id nas 3 tabelas.
-- Bloco final (falha fechada): RLS, políticas, privilégios, gatilhos, índices, FK, funções (dono, search_path, ACL) e dono de TODA
-- função SECURITY DEFINER dos esquemas da aplicação.
--
-- Nenhuma função desta migração é SECURITY DEFINER. Reversão manual: scripts/down/20261210001100_f4_envios_fiscais.sql
-- (recusa com envio ou exportação registrados).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4g2_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_ENVIOS_FISCAIS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.fiscal_documents', 'public.fiscal_document_files', 'public.fiscal_document_events',
                                    'public.fiscal_received_documents', 'public.company_establishments'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F4_ENVIOS_FISCAIS_DEPENDENCY_MISSING:%', dependency
        USING HINT = 'As migrações até a 20261210000800 (documentos v2, arquivo fiscal e documentos recebidos) precisam estar aplicadas.';
    END IF;
  END LOOP;
  IF pg_catalog.to_regprocedure('dz23_private.f4_fiscal_reject_mutation()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F4_ENVIOS_FISCAIS_DEPENDENCY_MISSING:%', 'dz23_private.f4_fiscal_reject_mutation()';
  END IF;
END
$f4g2_role$;

-- 1. Configuração do envio automático por estabelecimento ---------------------------------------------------------------
CREATE TABLE public.fiscal_delivery_settings (
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL,
    tenant_key text GENERATED ALWAYS AS ((tenant_id)::text) STORED,
    company_key text GENERATED ALWAYS AS ((company_id)::text) STORED,
    establishment_id uuid NOT NULL,
    auto_send_customer boolean DEFAULT false NOT NULL,
    auto_send_accountant boolean DEFAULT false NOT NULL,
    accountant_email text,
    auto_customer_since timestamp with time zone,
    auto_accountant_since timestamp with time zone,
    updated_by text NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    CONSTRAINT fiscal_delivery_settings_pkey PRIMARY KEY (tenant_id, company_id, establishment_id),
    CONSTRAINT fiscal_delivery_settings_establishment_fkey FOREIGN KEY (tenant_key, company_key, establishment_id) REFERENCES public.company_establishments (tenant_id, company_id, id),
    CONSTRAINT fiscal_delivery_settings_email_check CHECK ((accountant_email IS NULL)
      OR ((pg_catalog.char_length(accountant_email) <= 320) AND (accountant_email ~ '^[^[:space:]@<>,;:"()\[\]\\]+@[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?\.[A-Za-z]{2,63}$'::text))),
    CONSTRAINT fiscal_delivery_settings_customer_since_check CHECK ((NOT auto_send_customer) OR (auto_customer_since IS NOT NULL)),
    CONSTRAINT fiscal_delivery_settings_accountant_check CHECK ((NOT auto_send_accountant) OR ((auto_accountant_since IS NOT NULL) AND (accountant_email IS NOT NULL))),
    CONSTRAINT fiscal_delivery_settings_actor_check CHECK (pg_catalog.char_length(pg_catalog.btrim(updated_by)) BETWEEN 1 AND 200)
);

COMMENT ON TABLE public.fiscal_delivery_settings IS
  'F4-G2: envio automático da nota autorizada ao cliente e ao contador, por estabelecimento. Padrão DESLIGADO (sem linha = desligado); ligar exige fiscal_setup aprovar. Só nota autorizada DEPOIS do corte (auto_*_since) e em produção é enviada sozinha.';

-- 2. Envios (só-inserção) -------------------------------------------------------------------------------------------------
CREATE TABLE public.fiscal_deliveries (
    id uuid NOT NULL,
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL,
    tenant_key text GENERATED ALWAYS AS ((tenant_id)::text) STORED,
    company_key text GENERATED ALWAYS AS ((company_id)::text) STORED,
    document_id uuid NOT NULL,
    establishment_id uuid NOT NULL,
    recipient_kind text NOT NULL,
    recipient_mask text NOT NULL,
    recipient_hash text NOT NULL,
    trigger text NOT NULL,
    idempotency_key text NOT NULL,
    outcome text NOT NULL,
    error_code text,
    channel_provider text,
    provider_message_id text,
    environment text NOT NULL,
    legally_valid boolean NOT NULL,
    xml_file_id uuid,
    pdf_file_id uuid,
    link_expires_at timestamp with time zone,
    requested_by text NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    CONSTRAINT fiscal_deliveries_pkey PRIMARY KEY (id),
    CONSTRAINT fiscal_deliveries_idempotency_key UNIQUE (tenant_id, company_id, document_id, recipient_kind, idempotency_key),
    CONSTRAINT fiscal_deliveries_document_fkey FOREIGN KEY (tenant_id, company_id, document_id) REFERENCES public.fiscal_documents (tenant_id, company_id, id),
    CONSTRAINT fiscal_deliveries_establishment_fkey FOREIGN KEY (tenant_key, company_key, establishment_id) REFERENCES public.company_establishments (tenant_id, company_id, id),
    CONSTRAINT fiscal_deliveries_xml_file_fkey FOREIGN KEY (xml_file_id) REFERENCES public.fiscal_document_files (id),
    CONSTRAINT fiscal_deliveries_pdf_file_fkey FOREIGN KEY (pdf_file_id) REFERENCES public.fiscal_document_files (id),
    CONSTRAINT fiscal_deliveries_kind_check CHECK (recipient_kind = ANY (ARRAY['cliente'::text, 'contador'::text])),
    CONSTRAINT fiscal_deliveries_trigger_check CHECK (trigger = ANY (ARRAY['manual'::text, 'automatico'::text])),
    CONSTRAINT fiscal_deliveries_outcome_check CHECK (outcome = ANY (ARRAY['enviado'::text, 'recusado'::text, 'incerto'::text, 'nao_enviado'::text])),
    CONSTRAINT fiscal_deliveries_environment_check CHECK (environment = ANY (ARRAY['simulacao'::text, 'homologacao'::text, 'producao'::text])),
    CONSTRAINT fiscal_deliveries_mask_check CHECK (pg_catalog.char_length(recipient_mask) BETWEEN 1 AND 340 AND recipient_mask !~ '^[^*]+@'),
    CONSTRAINT fiscal_deliveries_hash_check CHECK (recipient_hash ~ '^[0-9a-f]{64}$'::text),
    CONSTRAINT fiscal_deliveries_key_check CHECK (idempotency_key ~ '^[A-Za-z0-9._:-]{1,128}$'::text),
    CONSTRAINT fiscal_deliveries_error_check CHECK ((outcome = 'enviado'::text) = (error_code IS NULL)
      AND ((error_code IS NULL) OR (error_code ~ '^[A-Z0-9_]{2,80}$'::text))),
    CONSTRAINT fiscal_deliveries_message_check CHECK ((outcome <> 'enviado'::text) OR (provider_message_id IS NOT NULL)),
    CONSTRAINT fiscal_deliveries_channel_check CHECK ((channel_provider IS NULL) OR (channel_provider ~ '^[a-z_]{2,40}$'::text)),
    CONSTRAINT fiscal_deliveries_link_check CHECK ((outcome = ANY (ARRAY['enviado'::text, 'incerto'::text])) = (link_expires_at IS NOT NULL)),
    CONSTRAINT fiscal_deliveries_actor_check CHECK (pg_catalog.char_length(pg_catalog.btrim(requested_by)) BETWEEN 1 AND 200)
);

COMMENT ON TABLE public.fiscal_deliveries IS
  'F4-G2: registro SÓ-INSERÇÃO de cada envio da nota ao cliente ou ao contador (quem, quando, para quem — mascarado — e resultado). Nunca guarda o e-mail em claro nem conteúdo; os arquivos ficam em fiscal_document_files.';
COMMENT ON COLUMN public.fiscal_deliveries.recipient_mask IS 'F4-G2: e-mail mascarado (m***@dominio). LGPD: o endereço em claro não é guardado aqui; recipient_hash serve só para conferir reenvio.';

CREATE UNIQUE INDEX fiscal_deliveries_automatic_key ON public.fiscal_deliveries USING btree (tenant_id, company_id, document_id, recipient_kind)
  WHERE (trigger = 'automatico'::text);
CREATE INDEX fiscal_deliveries_document_idx ON public.fiscal_deliveries USING btree (tenant_id, company_id, document_id, created_at);

CREATE FUNCTION dz23_private.f4_fiscal_delivery_stamp() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $stamp$
DECLARE
  v_document record;
  v_file record;
BEGIN
  SELECT d.canonical_status, d.environment, d.establishment_id, d.model_version
    INTO v_document
    FROM public.fiscal_documents AS d
   WHERE d.tenant_id = NEW.tenant_id AND d.company_id = NEW.company_id AND d.id = NEW.document_id;
  IF NOT FOUND OR v_document.model_version <> 2 THEN
    RAISE EXCEPTION 'FISCAL_DELIVERY_DOCUMENT_NOT_FOUND' USING ERRCODE = '23503', HINT = 'DZ23_FISCAL_DELIVERY_DOCUMENT_NOT_FOUND',
      DETAIL = 'O envio se liga a uma nota v2 desta empresa.';
  END IF;
  NEW.establishment_id := v_document.establishment_id;
  NEW.environment := v_document.environment;
  NEW.legally_valid := (v_document.environment = 'producao');
  NEW.created_at := pg_catalog.now();
  IF NEW.outcome = ANY (ARRAY['enviado', 'incerto']) THEN
    IF v_document.canonical_status <> 'autorizada' THEN
      RAISE EXCEPTION 'FISCAL_DELIVERY_DOCUMENT_NOT_AUTHORIZED' USING ERRCODE = '23514', HINT = 'DZ23_FISCAL_DELIVERY_DOCUMENT_NOT_AUTHORIZED',
        DETAIL = pg_catalog.format('Só nota autorizada é enviada (a nota está %s).', v_document.canonical_status);
    END IF;
    IF NEW.recipient_kind = 'contador' AND v_document.environment <> 'producao' THEN
      RAISE EXCEPTION 'FISCAL_DELIVERY_NOT_LEGALLY_VALID' USING ERRCODE = '23514', HINT = 'DZ23_FISCAL_DELIVERY_NOT_LEGALLY_VALID',
        DETAIL = 'Nota de simulação ou homologação não tem valor fiscal e não vai ao contador.';
    END IF;
  END IF;
  IF NEW.xml_file_id IS NOT NULL THEN
    SELECT f.kind INTO v_file FROM public.fiscal_document_files AS f
     WHERE f.tenant_id = NEW.tenant_id AND f.company_id = NEW.company_id AND f.id = NEW.xml_file_id AND f.document_id = NEW.document_id;
    IF NOT FOUND OR v_file.kind <> 'xml_autorizado' THEN
      RAISE EXCEPTION 'FISCAL_DELIVERY_FILE_MISMATCH' USING ERRCODE = '23514', HINT = 'DZ23_FISCAL_DELIVERY_FILE_MISMATCH',
        DETAIL = 'O XML do envio é o XML autorizado guardado DESTA nota.';
    END IF;
  END IF;
  IF NEW.pdf_file_id IS NOT NULL THEN
    SELECT f.kind INTO v_file FROM public.fiscal_document_files AS f
     WHERE f.tenant_id = NEW.tenant_id AND f.company_id = NEW.company_id AND f.id = NEW.pdf_file_id AND f.document_id = NEW.document_id;
    IF NOT FOUND OR v_file.kind <> 'pdf' THEN
      RAISE EXCEPTION 'FISCAL_DELIVERY_FILE_MISMATCH' USING ERRCODE = '23514', HINT = 'DZ23_FISCAL_DELIVERY_FILE_MISMATCH',
        DETAIL = 'O PDF do envio é o PDF guardado DESTA nota.';
    END IF;
  END IF;
  RETURN NEW;
END;
$stamp$;
ALTER FUNCTION dz23_private.f4_fiscal_delivery_stamp() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_fiscal_delivery_stamp() FROM PUBLIC;

CREATE TRIGGER trg_fiscal_deliveries_stamp BEFORE INSERT ON public.fiscal_deliveries FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_delivery_stamp();
CREATE TRIGGER trg_fiscal_deliveries_append_only BEFORE UPDATE OR DELETE ON public.fiscal_deliveries FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_fiscal_deliveries_no_truncate BEFORE TRUNCATE ON public.fiscal_deliveries FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();

-- 3. Fila de exportações por competência ----------------------------------------------------------------------------------
CREATE TABLE public.fiscal_batch_exports (
    id uuid NOT NULL,
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL,
    tenant_key text GENERATED ALWAYS AS ((tenant_id)::text) STORED,
    company_key text GENERATED ALWAYS AS ((company_id)::text) STORED,
    establishment_id uuid NOT NULL,
    competence text NOT NULL,
    environment text NOT NULL,
    owner_scope text,
    status text DEFAULT 'pendente'::text NOT NULL,
    requested_by text NOT NULL,
    requested_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    started_at timestamp with time zone,
    finished_at timestamp with time zone,
    attempts integer DEFAULT 0 NOT NULL,
    object_key text,
    sha256 text,
    size_bytes bigint,
    file_count integer,
    expires_at timestamp with time zone,
    object_purged_at timestamp with time zone,
    error_code text,
    CONSTRAINT fiscal_batch_exports_pkey PRIMARY KEY (id),
    CONSTRAINT fiscal_batch_exports_establishment_fkey FOREIGN KEY (tenant_key, company_key, establishment_id) REFERENCES public.company_establishments (tenant_id, company_id, id),
    CONSTRAINT fiscal_batch_exports_competence_check CHECK (competence ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'::text),
    CONSTRAINT fiscal_batch_exports_environment_check CHECK (environment = ANY (ARRAY['simulacao'::text, 'homologacao'::text, 'producao'::text])),
    CONSTRAINT fiscal_batch_exports_status_check CHECK (status = ANY (ARRAY['pendente'::text, 'gerando'::text, 'pronta'::text, 'falhou'::text])),
    CONSTRAINT fiscal_batch_exports_owner_check CHECK ((owner_scope IS NULL) OR (pg_catalog.char_length(pg_catalog.btrim(owner_scope)) BETWEEN 1 AND 200)),
    CONSTRAINT fiscal_batch_exports_actor_check CHECK (pg_catalog.char_length(pg_catalog.btrim(requested_by)) BETWEEN 1 AND 200),
    CONSTRAINT fiscal_batch_exports_attempts_check CHECK (attempts BETWEEN 0 AND 20),
    CONSTRAINT fiscal_batch_exports_ready_check CHECK ((status = 'pronta'::text) = ((object_key IS NOT NULL) AND (sha256 IS NOT NULL) AND (size_bytes IS NOT NULL)
      AND (file_count IS NOT NULL) AND (finished_at IS NOT NULL) AND (expires_at IS NOT NULL))),
    CONSTRAINT fiscal_batch_exports_error_check CHECK (((status = 'falhou'::text) = (error_code IS NOT NULL AND status = 'falhou'::text) OR (status = 'pendente'::text))
      AND ((status <> 'pronta'::text) OR (error_code IS NULL)) AND ((error_code IS NULL) OR (error_code ~ '^[A-Z0-9_]{2,80}$'::text))),
    CONSTRAINT fiscal_batch_exports_object_check CHECK ((object_key IS NULL) OR (object_key ~ '^fiscal-exports/[A-Za-z0-9_-]{1,64}/[A-Za-z0-9_-]{1,64}/[0-9a-f-]{36}\.zip$'::text)),
    CONSTRAINT fiscal_batch_exports_sha256_check CHECK ((sha256 IS NULL) OR (sha256 ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT fiscal_batch_exports_purged_check CHECK ((object_purged_at IS NULL) OR (status = 'pronta'::text)),
    CONSTRAINT fiscal_batch_exports_size_check CHECK (((size_bytes IS NULL) OR (size_bytes BETWEEN 22 AND 4294967295)) AND ((file_count IS NULL) OR (file_count BETWEEN 0 AND 20000)))
);

COMMENT ON TABLE public.fiscal_batch_exports IS
  'F4-G2: fila das exportações fiscais por competência (ZIP com XML emitidos, de eventos e recebidos + manifesto.csv), geradas pelo worker. O pacote fica no armazenamento com link curto e prazo de 7 dias (vencido, o worker apaga o ZIP e marca object_purged_at); não é prova (os XML guardados em fiscal_document_files são).';

CREATE UNIQUE INDEX fiscal_batch_exports_active_key ON public.fiscal_batch_exports USING btree (tenant_id, company_id, establishment_id, competence, environment, COALESCE(owner_scope, ''::text))
  WHERE (status = ANY (ARRAY['pendente'::text, 'gerando'::text]));
CREATE INDEX fiscal_batch_exports_list_idx ON public.fiscal_batch_exports USING btree (tenant_id, company_id, requested_at DESC);

CREATE FUNCTION dz23_private.f4_fiscal_export_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.establishment_id IS DISTINCT FROM OLD.establishment_id OR NEW.competence IS DISTINCT FROM OLD.competence
     OR NEW.environment IS DISTINCT FROM OLD.environment OR NEW.owner_scope IS DISTINCT FROM OLD.owner_scope
     OR NEW.requested_by IS DISTINCT FROM OLD.requested_by OR NEW.requested_at IS DISTINCT FROM OLD.requested_at THEN
    RAISE EXCEPTION 'FISCAL_EXPORT_REQUEST_IMMUTABLE' USING ERRCODE = '23514', HINT = 'DZ23_FISCAL_EXPORT_REQUEST_IMMUTABLE',
      DETAIL = 'O pedido de exportação (quem, onde, competência, ambiente, escopo) não muda.';
  END IF;
  -- O único ajuste de pacote pronto: marcar que o arquivo vencido saiu do armazenamento (o worker apaga o ZIP depois do prazo).
  IF OLD.status = 'pronta' AND OLD.object_purged_at IS NULL AND NEW.object_purged_at IS NOT NULL AND NEW.status = 'pronta'
     AND NEW.object_key IS NOT DISTINCT FROM OLD.object_key AND NEW.sha256 IS NOT DISTINCT FROM OLD.sha256 AND NEW.size_bytes IS NOT DISTINCT FROM OLD.size_bytes
     AND NEW.file_count IS NOT DISTINCT FROM OLD.file_count AND NEW.expires_at IS NOT DISTINCT FROM OLD.expires_at AND NEW.finished_at IS NOT DISTINCT FROM OLD.finished_at THEN
    RETURN NEW;
  END IF;
  IF OLD.status = ANY (ARRAY['pronta', 'falhou']) THEN
    RAISE EXCEPTION 'FISCAL_EXPORT_FINAL' USING ERRCODE = '23514', HINT = 'DZ23_FISCAL_EXPORT_FINAL',
      DETAIL = 'Exportação pronta ou falhada não muda; peça outra.';
  END IF;
  IF NOT ((OLD.status = 'pendente' AND NEW.status = 'gerando')
       OR (OLD.status = 'gerando' AND NEW.status = ANY (ARRAY['gerando', 'pronta', 'falhou', 'pendente']))) THEN
    RAISE EXCEPTION 'FISCAL_EXPORT_TRANSITION' USING ERRCODE = '23514', HINT = 'DZ23_FISCAL_EXPORT_TRANSITION',
      DETAIL = pg_catalog.format('Transição %s → %s não existe na fila.', OLD.status, NEW.status);
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.f4_fiscal_export_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_fiscal_export_guard() FROM PUBLIC;

CREATE TRIGGER trg_fiscal_batch_exports_guard BEFORE UPDATE ON public.fiscal_batch_exports FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_export_guard();
CREATE TRIGGER trg_fiscal_batch_exports_no_delete BEFORE DELETE ON public.fiscal_batch_exports FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_fiscal_batch_exports_no_truncate BEFORE TRUNCATE ON public.fiscal_batch_exports FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();

-- 4. RLS e privilégios ---------------------------------------------------------------------------------------------------
ALTER TABLE public.fiscal_delivery_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fiscal_delivery_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY fiscal_delivery_settings_app_select ON public.fiscal_delivery_settings FOR SELECT TO dz23_app
  USING (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_delivery_settings_app_insert ON public.fiscal_delivery_settings FOR INSERT TO dz23_app
  WITH CHECK (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_delivery_settings_app_update ON public.fiscal_delivery_settings FOR UPDATE TO dz23_app
  USING (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_delivery_settings_migrator ON public.fiscal_delivery_settings TO dz23_migrator USING (true) WITH CHECK (true);

ALTER TABLE public.fiscal_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fiscal_deliveries FORCE ROW LEVEL SECURITY;
CREATE POLICY fiscal_deliveries_app_select ON public.fiscal_deliveries FOR SELECT TO dz23_app
  USING (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_deliveries_app_insert ON public.fiscal_deliveries FOR INSERT TO dz23_app
  WITH CHECK (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_deliveries_migrator ON public.fiscal_deliveries TO dz23_migrator USING (true) WITH CHECK (true);

ALTER TABLE public.fiscal_batch_exports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fiscal_batch_exports FORCE ROW LEVEL SECURITY;
CREATE POLICY fiscal_batch_exports_app_select ON public.fiscal_batch_exports FOR SELECT TO dz23_app
  USING (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_batch_exports_app_insert ON public.fiscal_batch_exports FOR INSERT TO dz23_app
  WITH CHECK (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_batch_exports_app_update ON public.fiscal_batch_exports FOR UPDATE TO dz23_app
  USING (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_batch_exports_migrator ON public.fiscal_batch_exports TO dz23_migrator USING (true) WITH CHECK (true);

-- Os privilégios padrão do esquema dão SELECT/INSERT/UPDATE/DELETE a dz23_app em tabela nova: tira tudo antes dos GRANT.
REVOKE ALL ON TABLE public.fiscal_delivery_settings, public.fiscal_deliveries, public.fiscal_batch_exports FROM PUBLIC;
REVOKE ALL ON TABLE public.fiscal_delivery_settings, public.fiscal_deliveries, public.fiscal_batch_exports
  FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT, UPDATE ON TABLE public.fiscal_delivery_settings TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.fiscal_deliveries TO dz23_app;
GRANT SELECT, INSERT, UPDATE ON TABLE public.fiscal_batch_exports TO dz23_app;

-- 5. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ---------------------------------------------
DO $f4g2_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_role text;
  v_table text;
  v_name text;
  v_policies constant jsonb := '{"fiscal_delivery_settings": ["fiscal_delivery_settings_app_select", "fiscal_delivery_settings_app_insert", "fiscal_delivery_settings_app_update", "fiscal_delivery_settings_migrator"],
    "fiscal_deliveries": ["fiscal_deliveries_app_select", "fiscal_deliveries_app_insert", "fiscal_deliveries_migrator"],
    "fiscal_batch_exports": ["fiscal_batch_exports_app_select", "fiscal_batch_exports_app_insert", "fiscal_batch_exports_app_update", "fiscal_batch_exports_migrator"]}'::jsonb;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['fiscal_delivery_settings', 'fiscal_deliveries', 'fiscal_batch_exports'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c
                    WHERE c.oid = pg_catalog.format('public.%I', v_table)::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F4_ENVIOS_FISCAIS_RLS_MISSING:%', v_table;
    END IF;
    IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p
         WHERE p.polrelid = pg_catalog.format('public.%I', v_table)::pg_catalog.regclass
           AND p.polname IN (SELECT pg_catalog.jsonb_array_elements_text(v_policies -> v_table))) <> pg_catalog.jsonb_array_length(v_policies -> v_table)
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS p
                   WHERE p.polrelid = pg_catalog.format('public.%I', v_table)::pg_catalog.regclass
                     AND p.polname NOT IN (SELECT pg_catalog.jsonb_array_elements_text(v_policies -> v_table))) THEN
      RAISE EXCEPTION 'DZ23_F4_ENVIOS_FISCAIS_POLICY_MISSING:%', v_table;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(v_role, pg_catalog.format('public.%I', v_table), 'DELETE,TRUNCATE,REFERENCES,TRIGGER')
         OR (v_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(v_role, pg_catalog.format('public.%I', v_table), 'SELECT,INSERT,UPDATE,REFERENCES')) THEN
        RAISE EXCEPTION 'DZ23_F4_ENVIOS_FISCAIS_PRIVILEGE:%:%', v_table, v_role;
      END IF;
    END LOOP;
    IF NOT pg_catalog.has_table_privilege('dz23_app', pg_catalog.format('public.%I', v_table), 'SELECT,INSERT') THEN
      RAISE EXCEPTION 'DZ23_F4_ENVIOS_FISCAIS_PRIVILEGE:%:dz23_app:select-insert', v_table;
    END IF;
  END LOOP;
  -- Só-inserção: a tabela de envios não pode ser atualizada nem pelo app.
  IF pg_catalog.has_table_privilege('dz23_app', 'public.fiscal_deliveries', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F4_ENVIOS_FISCAIS_PRIVILEGE:fiscal_deliveries:update';
  END IF;
  IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.fiscal_delivery_settings', 'UPDATE')
     OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.fiscal_batch_exports', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F4_ENVIOS_FISCAIS_PRIVILEGE:dz23_app:update';
  END IF;

  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
       WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
         AND ((t.tgrelid = 'public.fiscal_deliveries'::pg_catalog.regclass AND t.tgname IN ('trg_fiscal_deliveries_stamp', 'trg_fiscal_deliveries_append_only', 'trg_fiscal_deliveries_no_truncate'))
           OR (t.tgrelid = 'public.fiscal_batch_exports'::pg_catalog.regclass AND t.tgname IN ('trg_fiscal_batch_exports_guard', 'trg_fiscal_batch_exports_no_delete', 'trg_fiscal_batch_exports_no_truncate')))) <> 6 THEN
    RAISE EXCEPTION 'DZ23_F4_ENVIOS_FISCAIS_TRIGGER_MISSING';
  END IF;

  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_index AS i JOIN pg_catalog.pg_class AS c ON c.oid = i.indexrelid
       WHERE c.relname IN ('fiscal_deliveries_automatic_key', 'fiscal_batch_exports_active_key') AND i.indisunique AND i.indpred IS NOT NULL) <> 2
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint AS k WHERE k.conrelid = 'public.fiscal_deliveries'::pg_catalog.regclass AND k.conname = 'fiscal_deliveries_idempotency_key' AND k.contype = 'u') THEN
    RAISE EXCEPTION 'DZ23_F4_ENVIOS_FISCAIS_INDEX_MISSING';
  END IF;

  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_constraint AS k WHERE k.conrelid = 'public.fiscal_deliveries'::pg_catalog.regclass AND k.contype = 'f') <> 4
     OR (SELECT pg_catalog.count(*) FROM pg_catalog.pg_constraint AS k WHERE k.conrelid = 'public.fiscal_delivery_settings'::pg_catalog.regclass AND k.contype = 'f') <> 1
     OR (SELECT pg_catalog.count(*) FROM pg_catalog.pg_constraint AS k WHERE k.conrelid = 'public.fiscal_batch_exports'::pg_catalog.regclass AND k.contype = 'f') <> 1 THEN
    RAISE EXCEPTION 'DZ23_F4_ENVIOS_FISCAIS_FK_MISSING';
  END IF;

  -- Funções: dono dz23_migrator, search_path fixo, NÃO SECURITY DEFINER, nada para PUBLIC nem para outro papel.
  FOREACH v_name IN ARRAY ARRAY['dz23_private.f4_fiscal_delivery_stamp()', 'dz23_private.f4_fiscal_export_guard()'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_name::pg_catalog.regprocedure AND p.proowner = v_migrator AND NOT p.prosecdef
         AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig))
       OR EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_name::pg_catalog.regprocedure
         AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee <> p.proowner))) THEN
      RAISE EXCEPTION 'DZ23_F4_ENVIOS_FISCAIS_FUNCTION_UNSAFE:%', v_name;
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
    RAISE EXCEPTION 'DZ23_F4_ENVIOS_FISCAIS_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f4g2_check$;

SET LOCAL search_path TO DEFAULT;
