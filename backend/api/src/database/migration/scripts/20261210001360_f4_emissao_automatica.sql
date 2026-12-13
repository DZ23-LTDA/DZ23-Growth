-- F4-H2 (REQ-F4-051): emissão automática ao receber, ligada pelo dono, e as lacunas de servidor da tela de Configurações
-- fiscais (I5): remoção do certificado A1. Migração para a frente; roda na transação do motor, como dz23_migrator. Cria 5
-- tabelas, 6 funções de gatilho (SECURITY INVOKER) e 15 gatilhos. Não apaga nem muda dado existente.
--
-- 1. public.fiscal_standing_approvals (SÓ-INSERÇÃO): a autorização permanente do dono para a emissão automática de UM
--    estabelecimento — escopo (gatilho + modelos), o texto exato mostrado, o previewHash da prévia, quem e quando. O instante
--    é o do banco (gatilho), comparável com o recorded_at dos eventos contábeis.
-- 2. public.fiscal_standing_approval_revocations (SÓ-INSERÇÃO): revogação (desligada / escopo_alterado), uma por autorização.
-- 3. public.fiscal_auto_issue_settings: configuração POR ESTABELECIMENTO, DESLIGADA por padrão (sem linha = desligada). O
--    gatilho dz23_private.f4_auto_issue_settings_guard só deixa LIGAR com uma autorização VIGENTE (não revogada), do MESMO
--    estabelecimento, com o MESMO gatilho, modelos e previewHash — mudar o escopo pede autorização nova. enabled_at = o
--    instante da autorização.
-- 4. public.fiscal_auto_issue_pendings: pendência "Nota não emitida automaticamente: <motivo>" (e "estorno: avalie cancelar ou
--    devolver"), uma por (evento, chave). Só muda de aberta para resolvida, uma vez, com quem e o quê.
-- 5. public.fiscal_certificate_removals (SÓ-INSERÇÃO): remoção do certificado A1 (o emissor apagou o arquivo; o DZ23 só tinha
--    metadados). O "certificado atual" passa a ser nenhum até outro ser enviado.
-- RLS ENABLE + FORCE por dz23.tenant_id/dz23.company_id nas 5 tabelas; dz23_app sem DELETE em nenhuma.
-- Bloco final (falha fechada): RLS, políticas, privilégios, gatilhos, FK, funções (dono, search_path, NÃO SECURITY DEFINER,
-- ACL) e dono de TODA função SECURITY DEFINER dos esquemas da aplicação.
--
-- Reversão manual: scripts/down/20261210001360_f4_emissao_automatica.sql (recusa com qualquer dado gravado).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4h2_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_EMISSAO_AUTOMATICA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.company_establishments', 'public.fiscal_documents', 'public.fiscal_certificates',
                                    'public.accounting_event_cursors', 'public.fiscal_document_origins'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F4_EMISSAO_AUTOMATICA_DEPENDENCY_MISSING:%', dependency
        USING HINT = 'As migrações até a 20261210001340 precisam estar aplicadas.';
    END IF;
  END LOOP;
  IF pg_catalog.to_regprocedure('dz23_private.f4_fiscal_reject_mutation()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F4_EMISSAO_AUTOMATICA_DEPENDENCY_MISSING:%', 'dz23_private.f4_fiscal_reject_mutation()';
  END IF;
END
$f4h2_role$;

-- 1. Autorizações permanentes (só-inserção) ---------------------------------------------------------------------------
CREATE TABLE public.fiscal_standing_approvals (
    id uuid NOT NULL,
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL,
    tenant_key text GENERATED ALWAYS AS ((tenant_id)::text) STORED,
    company_key text GENERATED ALWAYS AS ((company_id)::text) STORED,
    establishment_id uuid NOT NULL,
    kind text DEFAULT 'emissao_automatica'::text NOT NULL,
    trigger text NOT NULL,
    models text[] NOT NULL,
    scope_sha256 text NOT NULL,
    shown_text text NOT NULL,
    preview_hash text NOT NULL,
    request_sha256 text NOT NULL,
    approved_by text NOT NULL,
    approved_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    CONSTRAINT fiscal_standing_approvals_pkey PRIMARY KEY (id),
    CONSTRAINT fiscal_standing_approvals_scope_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fiscal_standing_approvals_establishment_fkey FOREIGN KEY (tenant_key, company_key, establishment_id) REFERENCES public.company_establishments (tenant_id, company_id, id),
    CONSTRAINT fiscal_standing_approvals_kind_check CHECK (kind = 'emissao_automatica'::text),
    CONSTRAINT fiscal_standing_approvals_trigger_check CHECK (trigger = ANY (ARRAY['ao_receber'::text, 'ao_confirmar_venda'::text])),
    CONSTRAINT fiscal_standing_approvals_models_check CHECK (pg_catalog.cardinality(models) BETWEEN 1 AND 2
      AND models <@ ARRAY['nfe'::text, 'nfse'::text, 'nfse_nacional'::text] AND NOT (models @> ARRAY['nfse'::text, 'nfse_nacional'::text])),
    CONSTRAINT fiscal_standing_approvals_hashes_check CHECK (scope_sha256 ~ '^[0-9a-f]{64}$'::text AND preview_hash ~ '^[0-9a-f]{64}$'::text
      AND request_sha256 ~ '^[0-9a-f]{64}$'::text),
    CONSTRAINT fiscal_standing_approvals_text_check CHECK (pg_catalog.char_length(pg_catalog.btrim(shown_text)) BETWEEN 20 AND 4000),
    CONSTRAINT fiscal_standing_approvals_actor_check CHECK (pg_catalog.char_length(pg_catalog.btrim(approved_by)) BETWEEN 1 AND 200)
);

COMMENT ON TABLE public.fiscal_standing_approvals IS
  'F4-H2: autorização permanente do dono para a emissão automática de um estabelecimento (escopo, texto mostrado, previewHash, quem, quando). SÓ-INSERÇÃO; cada nota automática grava o id dela (fiscal_documents.standing_approval_id).';

-- 2. Revogações (só-inserção) -----------------------------------------------------------------------------------------
CREATE TABLE public.fiscal_standing_approval_revocations (
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL,
    approval_id uuid NOT NULL,
    reason text NOT NULL,
    revoked_by text NOT NULL,
    revoked_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    CONSTRAINT fiscal_standing_approval_revocations_pkey PRIMARY KEY (tenant_id, company_id, approval_id),
    CONSTRAINT fiscal_standing_approval_revocations_approval_fkey FOREIGN KEY (tenant_id, company_id, approval_id) REFERENCES public.fiscal_standing_approvals (tenant_id, company_id, id),
    CONSTRAINT fiscal_standing_approval_revocations_reason_check CHECK (reason = ANY (ARRAY['desligada'::text, 'escopo_alterado'::text])),
    CONSTRAINT fiscal_standing_approval_revocations_actor_check CHECK (pg_catalog.char_length(pg_catalog.btrim(revoked_by)) BETWEEN 1 AND 200)
);

COMMENT ON TABLE public.fiscal_standing_approval_revocations IS
  'F4-H2: revogação da autorização permanente (desligada ou escopo alterado), uma por autorização. SÓ-INSERÇÃO.';

-- Carimbo do instante (o do banco) e conferência do texto nas duas tabelas só-inserção.
CREATE FUNCTION dz23_private.f4_standing_approval_stamp() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $stamp$
BEGIN
  IF TG_TABLE_NAME = 'fiscal_standing_approvals' THEN
    NEW.approved_at := pg_catalog.now();
    NEW.models := ARRAY(SELECT DISTINCT m FROM pg_catalog.unnest(NEW.models) AS m ORDER BY m);
  ELSE
    NEW.revoked_at := pg_catalog.now();
  END IF;
  RETURN NEW;
END;
$stamp$;
ALTER FUNCTION dz23_private.f4_standing_approval_stamp() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_standing_approval_stamp() FROM PUBLIC;

CREATE TRIGGER trg_fiscal_standing_approvals_stamp BEFORE INSERT ON public.fiscal_standing_approvals FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_standing_approval_stamp();
CREATE TRIGGER trg_fiscal_standing_approvals_append_only BEFORE UPDATE OR DELETE ON public.fiscal_standing_approvals FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_fiscal_standing_approvals_no_truncate BEFORE TRUNCATE ON public.fiscal_standing_approvals FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_fiscal_standing_approval_revocations_stamp BEFORE INSERT ON public.fiscal_standing_approval_revocations FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_standing_approval_stamp();
CREATE TRIGGER trg_fiscal_standing_approval_revocations_append_only BEFORE UPDATE OR DELETE ON public.fiscal_standing_approval_revocations FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_fiscal_standing_approval_revocations_no_truncate BEFORE TRUNCATE ON public.fiscal_standing_approval_revocations FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();

-- 3. Configuração por estabelecimento ---------------------------------------------------------------------------------
CREATE TABLE public.fiscal_auto_issue_settings (
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL,
    tenant_key text GENERATED ALWAYS AS ((tenant_id)::text) STORED,
    company_key text GENERATED ALWAYS AS ((company_id)::text) STORED,
    establishment_id uuid NOT NULL,
    enabled boolean DEFAULT false NOT NULL,
    trigger text,
    models text[],
    standing_approval_id uuid,
    preview_hash text,
    enabled_by text,
    enabled_at timestamp with time zone,
    row_version integer DEFAULT 0 NOT NULL,
    updated_by text NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    CONSTRAINT fiscal_auto_issue_settings_pkey PRIMARY KEY (tenant_id, company_id, establishment_id),
    CONSTRAINT fiscal_auto_issue_settings_establishment_fkey FOREIGN KEY (tenant_key, company_key, establishment_id) REFERENCES public.company_establishments (tenant_id, company_id, id),
    CONSTRAINT fiscal_auto_issue_settings_approval_fkey FOREIGN KEY (tenant_id, company_id, standing_approval_id) REFERENCES public.fiscal_standing_approvals (tenant_id, company_id, id),
    CONSTRAINT fiscal_auto_issue_settings_trigger_check CHECK ((trigger IS NULL) OR (trigger = ANY (ARRAY['ao_receber'::text, 'ao_confirmar_venda'::text]))),
    CONSTRAINT fiscal_auto_issue_settings_models_check CHECK ((models IS NULL) OR (pg_catalog.cardinality(models) BETWEEN 1 AND 2
      AND models <@ ARRAY['nfe'::text, 'nfse'::text, 'nfse_nacional'::text] AND NOT (models @> ARRAY['nfse'::text, 'nfse_nacional'::text]))),
    CONSTRAINT fiscal_auto_issue_settings_enabled_check CHECK (enabled = (standing_approval_id IS NOT NULL)
      AND ((NOT enabled) OR ((trigger IS NOT NULL) AND (models IS NOT NULL) AND (preview_hash IS NOT NULL) AND (enabled_by IS NOT NULL) AND (enabled_at IS NOT NULL)))),
    CONSTRAINT fiscal_auto_issue_settings_hash_check CHECK ((preview_hash IS NULL) OR (preview_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT fiscal_auto_issue_settings_actor_check CHECK (pg_catalog.char_length(pg_catalog.btrim(updated_by)) BETWEEN 1 AND 200
      AND ((enabled_by IS NULL) OR (pg_catalog.char_length(pg_catalog.btrim(enabled_by)) BETWEEN 1 AND 200))),
    CONSTRAINT fiscal_auto_issue_settings_version_check CHECK (row_version >= 0)
);

COMMENT ON TABLE public.fiscal_auto_issue_settings IS
  'F4-H2: emissão automática por estabelecimento. Padrão DESLIGADA (sem linha = desligada). Ligar exige fiscal_setup aprovar e uma autorização permanente vigente com o MESMO escopo (o gatilho confere); só evento registrado depois da autorização emite.';

-- Ligar só com autorização vigente do mesmo estabelecimento e escopo; chave da linha imutável.
CREATE FUNCTION dz23_private.f4_auto_issue_settings_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_approval record;
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.establishment_id IS DISTINCT FROM OLD.establishment_id) THEN
    RAISE EXCEPTION 'FISCAL_AUTO_ISSUE_SETTINGS_IMMUTABLE' USING ERRCODE = '23514', HINT = 'DZ23_FISCAL_AUTO_ISSUE_SETTINGS_IMMUTABLE',
      DETAIL = 'A configuração pertence a um estabelecimento; não muda de dono.';
  END IF;
  IF NEW.models IS NOT NULL THEN
    NEW.models := ARRAY(SELECT DISTINCT m FROM pg_catalog.unnest(NEW.models) AS m ORDER BY m);
  END IF;
  IF NEW.enabled THEN
    SELECT a.establishment_id, a.trigger, a.models, a.preview_hash, a.approved_at,
           EXISTS (SELECT 1 FROM public.fiscal_standing_approval_revocations AS r
                    WHERE r.tenant_id = a.tenant_id AND r.company_id = a.company_id AND r.approval_id = a.id) AS revoked
      INTO v_approval
      FROM public.fiscal_standing_approvals AS a
     WHERE a.tenant_id = NEW.tenant_id AND a.company_id = NEW.company_id AND a.id = NEW.standing_approval_id;
    IF NOT FOUND OR v_approval.revoked OR v_approval.establishment_id <> NEW.establishment_id OR v_approval.trigger IS DISTINCT FROM NEW.trigger
       OR v_approval.models IS DISTINCT FROM NEW.models OR v_approval.preview_hash IS DISTINCT FROM NEW.preview_hash THEN
      RAISE EXCEPTION 'FISCAL_AUTO_ISSUE_APPROVAL_MISMATCH' USING ERRCODE = '23514', HINT = 'DZ23_FISCAL_AUTO_ISSUE_APPROVAL_MISMATCH',
        DETAIL = 'Ligar a emissão automática exige a autorização vigente deste estabelecimento com o mesmo escopo e a mesma prévia.';
    END IF;
    NEW.enabled_at := v_approval.approved_at;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    NEW.updated_at := pg_catalog.now();
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.f4_auto_issue_settings_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_auto_issue_settings_guard() FROM PUBLIC;

CREATE TRIGGER trg_fiscal_auto_issue_settings_guard BEFORE INSERT OR UPDATE ON public.fiscal_auto_issue_settings FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_auto_issue_settings_guard();
CREATE TRIGGER trg_fiscal_auto_issue_settings_no_delete BEFORE DELETE ON public.fiscal_auto_issue_settings FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_fiscal_auto_issue_settings_no_truncate BEFORE TRUNCATE ON public.fiscal_auto_issue_settings FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();

-- 4. Pendências da emissão automática -----------------------------------------------------------------------------------
CREATE TABLE public.fiscal_auto_issue_pendings (
    id uuid NOT NULL,
    tenant_id uuid NOT NULL,
    company_id uuid NOT NULL,
    tenant_key text GENERATED ALWAYS AS ((tenant_id)::text) STORED,
    company_key text GENERATED ALWAYS AS ((company_id)::text) STORED,
    establishment_id uuid,
    event_id uuid NOT NULL,
    event_seq bigint NOT NULL,
    dedupe_key text NOT NULL,
    kind text NOT NULL,
    reason_code text NOT NULL,
    message text NOT NULL,
    origin_kind text,
    origin_id text,
    sales_document_id uuid,
    fiscal_document_id uuid,
    standing_approval_id uuid,
    status text DEFAULT 'aberta'::text NOT NULL,
    resolution text,
    resolved_by text,
    resolved_at timestamp with time zone,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    CONSTRAINT fiscal_auto_issue_pendings_pkey PRIMARY KEY (id),
    CONSTRAINT fiscal_auto_issue_pendings_event_key UNIQUE (tenant_id, company_id, event_id, dedupe_key),
    CONSTRAINT fiscal_auto_issue_pendings_establishment_fkey FOREIGN KEY (tenant_key, company_key, establishment_id) REFERENCES public.company_establishments (tenant_id, company_id, id),
    CONSTRAINT fiscal_auto_issue_pendings_document_fkey FOREIGN KEY (tenant_id, company_id, fiscal_document_id) REFERENCES public.fiscal_documents (tenant_id, company_id, id),
    CONSTRAINT fiscal_auto_issue_pendings_approval_fkey FOREIGN KEY (tenant_id, company_id, standing_approval_id) REFERENCES public.fiscal_standing_approvals (tenant_id, company_id, id),
    CONSTRAINT fiscal_auto_issue_pendings_kind_check CHECK (kind = ANY (ARRAY['nao_emitida'::text, 'estorno_avaliar'::text])),
    CONSTRAINT fiscal_auto_issue_pendings_message_check CHECK (pg_catalog.char_length(message) BETWEEN 10 AND 1000
      AND ((kind <> 'nao_emitida'::text) OR (message LIKE 'Nota não emitida automaticamente: %'::text))),
    CONSTRAINT fiscal_auto_issue_pendings_codes_check CHECK (reason_code ~ '^[A-Z0-9_]{2,80}$'::text AND dedupe_key ~ '^[a-z0-9_:-]{1,80}$'::text
      AND event_seq > 0),
    CONSTRAINT fiscal_auto_issue_pendings_origin_check CHECK (((origin_kind IS NULL) = (origin_id IS NULL))
      AND ((origin_kind IS NULL) OR (origin_kind = ANY (ARRAY['venda'::text, 'contrato_ciclo'::text])))
      AND ((origin_id IS NULL) OR (origin_id ~ '^[0-9a-f:-]{36,73}$'::text))),
    CONSTRAINT fiscal_auto_issue_pendings_status_check CHECK (status = ANY (ARRAY['aberta'::text, 'resolvida'::text])),
    CONSTRAINT fiscal_auto_issue_pendings_resolution_check CHECK ((status = 'resolvida'::text) = ((resolution IS NOT NULL) AND (resolved_by IS NOT NULL) AND (resolved_at IS NOT NULL))
      AND ((resolution IS NULL) OR (pg_catalog.char_length(pg_catalog.btrim(resolution)) BETWEEN 3 AND 500))),
    CONSTRAINT fiscal_auto_issue_pendings_actor_check CHECK (pg_catalog.char_length(pg_catalog.btrim(created_by)) BETWEEN 1 AND 200
      AND ((resolved_by IS NULL) OR (pg_catalog.char_length(pg_catalog.btrim(resolved_by)) BETWEEN 1 AND 200)))
);

COMMENT ON TABLE public.fiscal_auto_issue_pendings IS
  'F4-H2: pendência visível da emissão automática ("Nota não emitida automaticamente: <motivo>"; estorno: "avalie cancelar ou devolver"). Uma por evento e chave; só muda de aberta para resolvida, uma vez. Sem dado pessoal: só ids e o motivo.';

CREATE INDEX fiscal_auto_issue_pendings_open_idx ON public.fiscal_auto_issue_pendings USING btree (tenant_id, company_id, status, created_at DESC);

CREATE FUNCTION dz23_private.f4_auto_issue_pending_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.created_at := pg_catalog.now();
    IF NEW.status <> 'aberta' THEN
      RAISE EXCEPTION 'FISCAL_AUTO_ISSUE_PENDING_TRANSITION' USING ERRCODE = '23514', HINT = 'DZ23_FISCAL_AUTO_ISSUE_PENDING_TRANSITION',
        DETAIL = 'Pendência nasce aberta.';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status <> 'aberta' OR NEW.status <> 'resolvida'
     OR NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.establishment_id IS DISTINCT FROM OLD.establishment_id OR NEW.event_id IS DISTINCT FROM OLD.event_id OR NEW.event_seq IS DISTINCT FROM OLD.event_seq
     OR NEW.dedupe_key IS DISTINCT FROM OLD.dedupe_key OR NEW.kind IS DISTINCT FROM OLD.kind OR NEW.reason_code IS DISTINCT FROM OLD.reason_code
     OR NEW.message IS DISTINCT FROM OLD.message OR NEW.origin_kind IS DISTINCT FROM OLD.origin_kind OR NEW.origin_id IS DISTINCT FROM OLD.origin_id
     OR NEW.sales_document_id IS DISTINCT FROM OLD.sales_document_id OR NEW.fiscal_document_id IS DISTINCT FROM OLD.fiscal_document_id
     OR NEW.standing_approval_id IS DISTINCT FROM OLD.standing_approval_id OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'FISCAL_AUTO_ISSUE_PENDING_TRANSITION' USING ERRCODE = '23514', HINT = 'DZ23_FISCAL_AUTO_ISSUE_PENDING_TRANSITION',
      DETAIL = 'A pendência só muda de aberta para resolvida, uma vez; o motivo e a origem não mudam.';
  END IF;
  NEW.resolved_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.f4_auto_issue_pending_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_auto_issue_pending_guard() FROM PUBLIC;

CREATE TRIGGER trg_fiscal_auto_issue_pendings_guard BEFORE INSERT OR UPDATE ON public.fiscal_auto_issue_pendings FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_auto_issue_pending_guard();
CREATE TRIGGER trg_fiscal_auto_issue_pendings_no_delete BEFORE DELETE ON public.fiscal_auto_issue_pendings FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_fiscal_auto_issue_pendings_no_truncate BEFORE TRUNCATE ON public.fiscal_auto_issue_pendings FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();

-- 5. Remoção do certificado A1 (só-inserção) -----------------------------------------------------------------------------
CREATE TABLE public.fiscal_certificate_removals (
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    certificate_id uuid NOT NULL,
    establishment_id uuid NOT NULL,
    reason text NOT NULL,
    removed_by text NOT NULL,
    removed_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    CONSTRAINT fiscal_certificate_removals_pkey PRIMARY KEY (tenant_id, company_id, certificate_id),
    CONSTRAINT fiscal_certificate_removals_certificate_fkey FOREIGN KEY (tenant_id, company_id, certificate_id) REFERENCES public.fiscal_certificates (tenant_id, company_id, id),
    CONSTRAINT fiscal_certificate_removals_establishment_fkey FOREIGN KEY (tenant_id, company_id, establishment_id) REFERENCES public.company_establishments (tenant_id, company_id, id),
    CONSTRAINT fiscal_certificate_removals_reason_check CHECK (pg_catalog.char_length(pg_catalog.btrim(reason)) BETWEEN 3 AND 500),
    CONSTRAINT fiscal_certificate_removals_actor_check CHECK (pg_catalog.char_length(pg_catalog.btrim(removed_by)) BETWEEN 1 AND 200)
);

COMMENT ON TABLE public.fiscal_certificate_removals IS
  'F4-H2 (I5): remoção do certificado A1 do estabelecimento (o emissor apagou o arquivo e a senha do cofre dele; o DZ23 só tinha metadados). SÓ-INSERÇÃO; o certificado atual passa a ser nenhum até outro envio.';

CREATE FUNCTION dz23_private.f4_certificate_removal_stamp() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $stamp$
DECLARE
  v_establishment uuid;
BEGIN
  SELECT c.establishment_id INTO v_establishment FROM public.fiscal_certificates AS c
   WHERE c.tenant_id = NEW.tenant_id AND c.company_id = NEW.company_id AND c.id = NEW.certificate_id;
  IF NOT FOUND OR v_establishment <> NEW.establishment_id THEN
    RAISE EXCEPTION 'FISCAL_CERTIFICATE_REMOVAL_MISMATCH' USING ERRCODE = '23514', HINT = 'DZ23_FISCAL_CERTIFICATE_REMOVAL_MISMATCH',
      DETAIL = 'A remoção é do certificado deste estabelecimento.';
  END IF;
  NEW.removed_at := pg_catalog.now();
  RETURN NEW;
END;
$stamp$;
ALTER FUNCTION dz23_private.f4_certificate_removal_stamp() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_certificate_removal_stamp() FROM PUBLIC;

CREATE TRIGGER trg_fiscal_certificate_removals_stamp BEFORE INSERT ON public.fiscal_certificate_removals FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_certificate_removal_stamp();
CREATE TRIGGER trg_fiscal_certificate_removals_append_only BEFORE UPDATE OR DELETE ON public.fiscal_certificate_removals FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();
CREATE TRIGGER trg_fiscal_certificate_removals_no_truncate BEFORE TRUNCATE ON public.fiscal_certificate_removals FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();

-- 6. RLS e privilégios ---------------------------------------------------------------------------------------------------
ALTER TABLE public.fiscal_standing_approvals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fiscal_standing_approvals FORCE ROW LEVEL SECURITY;
CREATE POLICY fiscal_standing_approvals_app_select ON public.fiscal_standing_approvals FOR SELECT TO dz23_app
  USING (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_standing_approvals_app_insert ON public.fiscal_standing_approvals FOR INSERT TO dz23_app
  WITH CHECK (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_standing_approvals_migrator ON public.fiscal_standing_approvals TO dz23_migrator USING (true) WITH CHECK (true);

ALTER TABLE public.fiscal_standing_approval_revocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fiscal_standing_approval_revocations FORCE ROW LEVEL SECURITY;
CREATE POLICY fiscal_standing_approval_revocations_app_select ON public.fiscal_standing_approval_revocations FOR SELECT TO dz23_app
  USING (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_standing_approval_revocations_app_insert ON public.fiscal_standing_approval_revocations FOR INSERT TO dz23_app
  WITH CHECK (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_standing_approval_revocations_migrator ON public.fiscal_standing_approval_revocations TO dz23_migrator USING (true) WITH CHECK (true);

ALTER TABLE public.fiscal_auto_issue_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fiscal_auto_issue_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY fiscal_auto_issue_settings_app_select ON public.fiscal_auto_issue_settings FOR SELECT TO dz23_app
  USING (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_auto_issue_settings_app_insert ON public.fiscal_auto_issue_settings FOR INSERT TO dz23_app
  WITH CHECK (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_auto_issue_settings_app_update ON public.fiscal_auto_issue_settings FOR UPDATE TO dz23_app
  USING (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_auto_issue_settings_migrator ON public.fiscal_auto_issue_settings TO dz23_migrator USING (true) WITH CHECK (true);

ALTER TABLE public.fiscal_auto_issue_pendings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fiscal_auto_issue_pendings FORCE ROW LEVEL SECURITY;
CREATE POLICY fiscal_auto_issue_pendings_app_select ON public.fiscal_auto_issue_pendings FOR SELECT TO dz23_app
  USING (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_auto_issue_pendings_app_insert ON public.fiscal_auto_issue_pendings FOR INSERT TO dz23_app
  WITH CHECK (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_auto_issue_pendings_app_update ON public.fiscal_auto_issue_pendings FOR UPDATE TO dz23_app
  USING (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK (((tenant_id)::text = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND ((company_id)::text = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_auto_issue_pendings_migrator ON public.fiscal_auto_issue_pendings TO dz23_migrator USING (true) WITH CHECK (true);

ALTER TABLE public.fiscal_certificate_removals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fiscal_certificate_removals FORCE ROW LEVEL SECURITY;
CREATE POLICY fiscal_certificate_removals_app_select ON public.fiscal_certificate_removals FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_certificate_removals_app_insert ON public.fiscal_certificate_removals FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fiscal_certificate_removals_migrator ON public.fiscal_certificate_removals TO dz23_migrator USING (true) WITH CHECK (true);

-- Os privilégios padrão do esquema dão SELECT/INSERT/UPDATE/DELETE a dz23_app em tabela nova: tira tudo antes dos GRANT.
REVOKE ALL ON TABLE public.fiscal_standing_approvals, public.fiscal_standing_approval_revocations, public.fiscal_auto_issue_settings,
  public.fiscal_auto_issue_pendings, public.fiscal_certificate_removals FROM PUBLIC;
REVOKE ALL ON TABLE public.fiscal_standing_approvals, public.fiscal_standing_approval_revocations, public.fiscal_auto_issue_settings,
  public.fiscal_auto_issue_pendings, public.fiscal_certificate_removals FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.fiscal_standing_approvals, public.fiscal_standing_approval_revocations, public.fiscal_certificate_removals TO dz23_app;
GRANT SELECT, INSERT, UPDATE ON TABLE public.fiscal_auto_issue_settings TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.fiscal_auto_issue_pendings TO dz23_app;
GRANT UPDATE (status, resolution, resolved_by, resolved_at) ON TABLE public.fiscal_auto_issue_pendings TO dz23_app;

-- 7. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ---------------------------------------------
DO $f4h2_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_role text;
  v_table text;
  v_name text;
  v_policies constant jsonb := '{
    "fiscal_standing_approvals": ["fiscal_standing_approvals_app_select", "fiscal_standing_approvals_app_insert", "fiscal_standing_approvals_migrator"],
    "fiscal_standing_approval_revocations": ["fiscal_standing_approval_revocations_app_select", "fiscal_standing_approval_revocations_app_insert", "fiscal_standing_approval_revocations_migrator"],
    "fiscal_auto_issue_settings": ["fiscal_auto_issue_settings_app_select", "fiscal_auto_issue_settings_app_insert", "fiscal_auto_issue_settings_app_update", "fiscal_auto_issue_settings_migrator"],
    "fiscal_auto_issue_pendings": ["fiscal_auto_issue_pendings_app_select", "fiscal_auto_issue_pendings_app_insert", "fiscal_auto_issue_pendings_app_update", "fiscal_auto_issue_pendings_migrator"],
    "fiscal_certificate_removals": ["fiscal_certificate_removals_app_select", "fiscal_certificate_removals_app_insert", "fiscal_certificate_removals_migrator"]}'::jsonb;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['fiscal_standing_approvals', 'fiscal_standing_approval_revocations', 'fiscal_auto_issue_settings',
                                 'fiscal_auto_issue_pendings', 'fiscal_certificate_removals'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c
                    WHERE c.oid = pg_catalog.format('public.%I', v_table)::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F4_EMISSAO_AUTOMATICA_RLS_MISSING:%', v_table;
    END IF;
    IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p
         WHERE p.polrelid = pg_catalog.format('public.%I', v_table)::pg_catalog.regclass
           AND p.polname IN (SELECT pg_catalog.jsonb_array_elements_text(v_policies -> v_table))) <> pg_catalog.jsonb_array_length(v_policies -> v_table)
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS p
                   WHERE p.polrelid = pg_catalog.format('public.%I', v_table)::pg_catalog.regclass
                     AND p.polname NOT IN (SELECT pg_catalog.jsonb_array_elements_text(v_policies -> v_table))) THEN
      RAISE EXCEPTION 'DZ23_F4_EMISSAO_AUTOMATICA_POLICY_MISSING:%', v_table;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(v_role, pg_catalog.format('public.%I', v_table), 'DELETE,TRUNCATE,REFERENCES,TRIGGER')
         OR (v_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(v_role, pg_catalog.format('public.%I', v_table), 'SELECT,INSERT,UPDATE,REFERENCES')) THEN
        RAISE EXCEPTION 'DZ23_F4_EMISSAO_AUTOMATICA_PRIVILEGE:%:%', v_table, v_role;
      END IF;
    END LOOP;
    IF NOT pg_catalog.has_table_privilege('dz23_app', pg_catalog.format('public.%I', v_table), 'SELECT,INSERT') THEN
      RAISE EXCEPTION 'DZ23_F4_EMISSAO_AUTOMATICA_PRIVILEGE:%:dz23_app:select-insert', v_table;
    END IF;
  END LOOP;
  -- Só-inserção: autorizações, revogações e remoções nunca são atualizadas pelo app; da pendência, só a resolução.
  IF pg_catalog.has_any_column_privilege('dz23_app', 'public.fiscal_standing_approvals', 'UPDATE')
     OR pg_catalog.has_any_column_privilege('dz23_app', 'public.fiscal_standing_approval_revocations', 'UPDATE')
     OR pg_catalog.has_any_column_privilege('dz23_app', 'public.fiscal_certificate_removals', 'UPDATE')
     OR pg_catalog.has_table_privilege('dz23_app', 'public.fiscal_auto_issue_pendings', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.fiscal_auto_issue_pendings', 'message', 'UPDATE')
     OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.fiscal_auto_issue_pendings', 'status', 'UPDATE')
     OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.fiscal_auto_issue_settings', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F4_EMISSAO_AUTOMATICA_PRIVILEGE:dz23_app:update';
  END IF;

  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
       WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
         AND t.tgrelid IN ('public.fiscal_standing_approvals'::pg_catalog.regclass, 'public.fiscal_standing_approval_revocations'::pg_catalog.regclass,
                           'public.fiscal_auto_issue_settings'::pg_catalog.regclass, 'public.fiscal_auto_issue_pendings'::pg_catalog.regclass,
                           'public.fiscal_certificate_removals'::pg_catalog.regclass)) <> 15 THEN
    RAISE EXCEPTION 'DZ23_F4_EMISSAO_AUTOMATICA_TRIGGER_MISSING';
  END IF;

  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_constraint AS k WHERE k.conrelid = 'public.fiscal_standing_approvals'::pg_catalog.regclass AND k.contype = 'f') <> 1
     OR (SELECT pg_catalog.count(*) FROM pg_catalog.pg_constraint AS k WHERE k.conrelid = 'public.fiscal_standing_approval_revocations'::pg_catalog.regclass AND k.contype = 'f') <> 1
     OR (SELECT pg_catalog.count(*) FROM pg_catalog.pg_constraint AS k WHERE k.conrelid = 'public.fiscal_auto_issue_settings'::pg_catalog.regclass AND k.contype = 'f') <> 2
     OR (SELECT pg_catalog.count(*) FROM pg_catalog.pg_constraint AS k WHERE k.conrelid = 'public.fiscal_auto_issue_pendings'::pg_catalog.regclass AND k.contype = 'f') <> 3
     OR (SELECT pg_catalog.count(*) FROM pg_catalog.pg_constraint AS k WHERE k.conrelid = 'public.fiscal_certificate_removals'::pg_catalog.regclass AND k.contype = 'f') <> 2 THEN
    RAISE EXCEPTION 'DZ23_F4_EMISSAO_AUTOMATICA_FK_MISSING';
  END IF;

  -- Funções: dono dz23_migrator, search_path fixo, NÃO SECURITY DEFINER, nada para PUBLIC nem para outro papel.
  FOREACH v_name IN ARRAY ARRAY['dz23_private.f4_standing_approval_stamp()', 'dz23_private.f4_auto_issue_settings_guard()',
                                'dz23_private.f4_auto_issue_pending_guard()', 'dz23_private.f4_certificate_removal_stamp()'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_name::pg_catalog.regprocedure AND p.proowner = v_migrator AND NOT p.prosecdef
         AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig))
       OR EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_name::pg_catalog.regprocedure
         AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee <> p.proowner))) THEN
      RAISE EXCEPTION 'DZ23_F4_EMISSAO_AUTOMATICA_FUNCTION_UNSAFE:%', v_name;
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
    RAISE EXCEPTION 'DZ23_F4_EMISSAO_AUTOMATICA_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f4h2_check$;

SET LOCAL search_path TO DEFAULT;
