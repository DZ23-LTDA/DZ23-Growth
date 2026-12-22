-- F6-B1 (REQ-F6-046, REQ-F6-011, REQ-F6-013, REQ-F6-016, REQ-F6-018, REQ-F6-020, REQ-F6-037; ADR-0009 §2.7, §2.8, §2.9):
-- tabelas próprias dos relatórios. Migração para a frente; roda na transação do motor, como dz23_migrator. Só cria (8
-- tabelas, 2 funções de gatilho, gatilhos, índices e políticas); não muda tabela existente nem apaga dado. Número
-- reservado pelo plano da F6 para a B1 (20261221000200).
--
-- Tabelas (todas com id uuid, tenant_id, company_id, created_at e created_by; as editáveis também com updated_at e
-- updated_by; as de histórico são só-inserção, sem updated_*):
--   report_definitions          relatório personalizado do construtor (D1): dono, nome (único por dono entre os não
--                               arquivados, sem diferenciar maiúsculas), conjunto de dados, definição JSON (objeto até
--                               16 kB), versão, visibilidade (privada | empresa) e arquivamento (apagar = arquivar).
--   report_definition_versions  cada versão da definição, só-inserção; única por (definição, versão).
--   report_saved_views          visão salva: filtros (objeto até 8 kB) e comparação de um relatório da biblioteca
--                               (report_key) OU de uma definição (definition_id), nunca dos dois.
--   report_exports              pedido de exportação (D2): fonte, versão da definição, hash dos filtros, formato, estado
--                               (pendente | gerando | pronto | falhou | expirado); pronto exige sha256, chave do objeto,
--                               bytes, linhas, expiração e fim; a chave do objeto começa com tenants/<inquilino>/
--                               companies/<empresa>/ (o arquivo de outra empresa não cabe na linha desta).
--   report_schedules            envio agendado (E1): fonte, filtros, comparação, formato, frequência (diaria | semanal com
--                               dia 1–7 | mensal com dia 1–28), hora local em minuto cheio, fuso, estado
--                               (aguardando_autorizacao | ativo | pausado | suspenso | encerrado), autorização vinculada
--                               (hash da prévia, quem e quando — os três juntos), versão e próxima ocorrência.
--   report_schedule_recipients  destinatários POR VERSÃO do agendamento (só-inserção): a lista válida é a da versão
--                               autorizada; trocar destinatário grava a lista nova na versão nova. No máximo 20 por versão
--                               (gatilho com trava por agendamento e versão), sem repetir pessoa na mesma versão.
--   report_schedule_events      linha do tempo do agendamento (só-inserção): criado, editado, autorizado (com o hash da
--                               prévia), pausado, retomado, suspenso (com motivo) e encerrado.
--   report_deliveries           entrega (só-inserção): uma por (agendamento, ocorrência AAAA-MM-DDTHH:MM local,
--                               destinatário) — chave única no banco; enviada exige provedor, id da mensagem e hash do
--                               corpo; pulada e falhou exigem motivo.
--
-- Proteções:
--   1. RLS ligado e forçado nas 8 tabelas; políticas <tabela>_app_* pela empresa da transação (dz23.tenant_id e
--      dz23.company_id; sem escopo, nada) e <tabela>_migrator.
--   2. Chaves estrangeiras compostas (tenant_id, company_id, <ref>_id) só entre as tabelas desta migração: versão aponta a
--      definição; visão aponta a definição; exportação e agendamento apontam a VERSÃO da definição; destinatário, evento
--      e entrega apontam o agendamento; entrega aponta a exportação. Pessoas (dono, destinatário) são ids de usuário em
--      texto, como no resto do banco; quem é membro ativo da empresa é regra do serviço (E1).
--   3. Privilégio mínimo: REVOKE ALL de PUBLIC e dos papéis de execução; dz23_app com SELECT e INSERT em todas e UPDATE
--      SÓ por coluna nas 4 editáveis (nunca id, escopo, dono, autoria, fonte nem chave de envio). Nenhum DELETE (apagar =
--      arquivar), TRUNCATE, REFERENCES ou TRIGGER; os demais papéis de execução não alcançam nada.
--   4. Só-inserção: dz23_private.report_reject_mutation (SECURITY INVOKER) recusa UPDATE, DELETE e TRUNCATE de todos,
--      inclusive o dono, nas 4 tabelas de histórico.
--   5. Nenhuma função com privilégio do dono (o plano: nenhuma é necessária). As duas funções de gatilho são SECURITY
--      INVOKER, com search_path = pg_catalog, dono dz23_migrator e nada para PUBLIC.
-- Bloco final (falha fechada): RLS, políticas, privilégios por papel e por coluna, ACL de PUBLIC, gatilhos, funções (dono,
-- search_path, ACL) e o dono (proowner) de toda função prosecdef dos esquemas da aplicação.
--
-- lock_timeout curto: só objetos novos e vazios. Reversão manual: scripts/down/20261221000200_f6_relatorios.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f6b1_role$
DECLARE
  v_role text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F6_RELATORIOS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regnamespace('dz23_private') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F6_RELATORIOS_DEPENDENCY_MISSING:%', 'dz23_private'
      USING HINT = 'As migrações da linha de base precisam estar aplicadas.';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = v_role) THEN
      RAISE EXCEPTION 'DZ23_F6_RELATORIOS_DEPENDENCY_MISSING:%', v_role;
    END IF;
  END LOOP;
END
$f6b1_role$;

-- 1. Funções de gatilho -----------------------------------------------------------------------------------------------

CREATE FUNCTION dz23_private.report_reject_mutation() RETURNS trigger
    LANGUAGE plpgsql SECURITY INVOKER
    SET search_path TO 'pg_catalog'
    AS $reject$
BEGIN
  RAISE EXCEPTION 'DZ23_REPORTS_APPEND_ONLY' USING ERRCODE = '42501', HINT = 'DZ23_REPORTS_APPEND_ONLY',
    DETAIL = pg_catalog.format('%s em %s: o histórico dos relatórios só recebe inserção; grave uma versão, um evento ou uma entrega nova.', TG_OP, TG_TABLE_NAME);
END;
$reject$;
ALTER FUNCTION dz23_private.report_reject_mutation() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.report_reject_mutation() FROM PUBLIC;

-- No máximo 20 destinatários por (agendamento, versão). A trava por agendamento e versão serializa inserções concorrentes
-- (duas transações não passam juntas do 20º). Roda com o papel de quem insere (RLS vale: conta só a empresa da sessão, que
-- é a mesma do agendamento pela política de inserção e pela chave estrangeira composta).
CREATE FUNCTION dz23_private.report_schedule_recipients_limit() RETURNS trigger
    LANGUAGE plpgsql SECURITY INVOKER
    SET search_path TO 'pg_catalog'
    AS $limit$
DECLARE
  v_count bigint;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    'dz23:report_schedule_recipients:' || NEW.schedule_id::text || ':' || NEW.schedule_version::text, 0));
  SELECT pg_catalog.count(*) INTO v_count
    FROM public.report_schedule_recipients AS r
   WHERE r.tenant_id = NEW.tenant_id AND r.company_id = NEW.company_id
     AND r.schedule_id = NEW.schedule_id AND r.schedule_version = NEW.schedule_version;
  IF v_count >= 20 THEN
    RAISE EXCEPTION 'DZ23_REPORT_SCHEDULE_RECIPIENTS_LIMIT:%', NEW.schedule_id USING ERRCODE = '23514',
      HINT = 'Um envio agendado tem no máximo 20 destinatários.';
  END IF;
  RETURN NEW;
END;
$limit$;
ALTER FUNCTION dz23_private.report_schedule_recipients_limit() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.report_schedule_recipients_limit() FROM PUBLIC;

-- 2. Tabelas ---------------------------------------------------------------------------------------------------------

CREATE TABLE public.report_definitions (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    owner_id text NOT NULL,
    name text NOT NULL,
    description text,
    dataset_key text NOT NULL,
    definition jsonb NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    visibility text DEFAULT 'privada'::text NOT NULL,
    idempotency_key text,
    request_fingerprint text,
    archived_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT report_definitions_pkey PRIMARY KEY (id),
    CONSTRAINT report_definitions_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT report_definitions_idempotency_key UNIQUE (tenant_id, company_id, owner_id, idempotency_key),
    CONSTRAINT report_definitions_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT report_definitions_owner_check CHECK (pg_catalog.btrim(owner_id) <> ''::text AND pg_catalog.char_length(owner_id) <= 200),
    CONSTRAINT report_definitions_name_check CHECK (pg_catalog.btrim(name) <> ''::text AND pg_catalog.char_length(name) <= 120),
    CONSTRAINT report_definitions_description_check CHECK (pg_catalog.char_length(COALESCE(description, ''::text)) <= 2000),
    CONSTRAINT report_definitions_dataset_check CHECK (dataset_key ~ '^[a-z_]{3,60}$'::text),
    CONSTRAINT report_definitions_definition_check CHECK (pg_catalog.jsonb_typeof(definition) = 'object'::text AND pg_catalog.octet_length((definition)::text) <= 16384),
    CONSTRAINT report_definitions_version_check CHECK (version >= 1),
    CONSTRAINT report_definitions_visibility_check CHECK (visibility = ANY (ARRAY['privada'::text, 'empresa'::text])),
    CONSTRAINT report_definitions_idempotency_check CHECK ((idempotency_key IS NULL) = (request_fingerprint IS NULL)
      AND (idempotency_key IS NULL OR pg_catalog.char_length(idempotency_key) BETWEEN 16 AND 128)
      AND (request_fingerprint IS NULL OR request_fingerprint ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT report_definitions_author_check CHECK (pg_catalog.btrim(created_by) <> ''::text AND pg_catalog.char_length(created_by) <= 200
      AND pg_catalog.char_length(COALESCE(updated_by, ''::text)) <= 200)
);

CREATE TABLE public.report_definition_versions (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    definition_id uuid NOT NULL,
    version integer NOT NULL,
    dataset_key text NOT NULL,
    definition jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT report_definition_versions_pkey PRIMARY KEY (id),
    CONSTRAINT report_definition_versions_version_key UNIQUE (tenant_id, company_id, definition_id, version),
    CONSTRAINT report_definition_versions_definition_fkey FOREIGN KEY (tenant_id, company_id, definition_id)
      REFERENCES public.report_definitions (tenant_id, company_id, id) ON DELETE RESTRICT,
    CONSTRAINT report_definition_versions_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT report_definition_versions_version_check CHECK (version >= 1),
    CONSTRAINT report_definition_versions_dataset_check CHECK (dataset_key ~ '^[a-z_]{3,60}$'::text),
    CONSTRAINT report_definition_versions_definition_check CHECK (pg_catalog.jsonb_typeof(definition) = 'object'::text AND pg_catalog.octet_length((definition)::text) <= 16384),
    CONSTRAINT report_definition_versions_author_check CHECK (pg_catalog.btrim(created_by) <> ''::text AND pg_catalog.char_length(created_by) <= 200)
);

CREATE TABLE public.report_saved_views (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    owner_id text NOT NULL,
    name text NOT NULL,
    target_kind text NOT NULL,
    report_key text,
    definition_id uuid,
    filters jsonb DEFAULT '{}'::jsonb NOT NULL,
    comparison text DEFAULT 'nenhuma'::text NOT NULL,
    visibility text DEFAULT 'privada'::text NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    idempotency_key text,
    request_fingerprint text,
    archived_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT report_saved_views_pkey PRIMARY KEY (id),
    CONSTRAINT report_saved_views_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT report_saved_views_idempotency_key UNIQUE (tenant_id, company_id, owner_id, idempotency_key),
    CONSTRAINT report_saved_views_definition_fkey FOREIGN KEY (tenant_id, company_id, definition_id)
      REFERENCES public.report_definitions (tenant_id, company_id, id) ON DELETE RESTRICT,
    CONSTRAINT report_saved_views_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT report_saved_views_owner_check CHECK (pg_catalog.btrim(owner_id) <> ''::text AND pg_catalog.char_length(owner_id) <= 200),
    CONSTRAINT report_saved_views_name_check CHECK (pg_catalog.btrim(name) <> ''::text AND pg_catalog.char_length(name) <= 120),
    CONSTRAINT report_saved_views_target_check CHECK (
      (target_kind = 'biblioteca'::text AND report_key IS NOT NULL AND definition_id IS NULL)
      OR (target_kind = 'personalizado'::text AND report_key IS NULL AND definition_id IS NOT NULL)),
    CONSTRAINT report_saved_views_report_key_check CHECK (report_key IS NULL OR report_key ~ '^[a-z][a-z0-9_]{2,60}$'::text),
    CONSTRAINT report_saved_views_filters_check CHECK (pg_catalog.jsonb_typeof(filters) = 'object'::text AND pg_catalog.octet_length((filters)::text) <= 8192),
    CONSTRAINT report_saved_views_comparison_check CHECK (comparison = ANY (ARRAY['nenhuma'::text, 'periodo_anterior'::text, 'ano_anterior'::text])),
    CONSTRAINT report_saved_views_visibility_check CHECK (visibility = ANY (ARRAY['privada'::text, 'empresa'::text])),
    CONSTRAINT report_saved_views_version_check CHECK (version >= 1),
    CONSTRAINT report_saved_views_idempotency_check CHECK ((idempotency_key IS NULL) = (request_fingerprint IS NULL)
      AND (idempotency_key IS NULL OR pg_catalog.char_length(idempotency_key) BETWEEN 16 AND 128)
      AND (request_fingerprint IS NULL OR request_fingerprint ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT report_saved_views_author_check CHECK (pg_catalog.btrim(created_by) <> ''::text AND pg_catalog.char_length(created_by) <= 200
      AND pg_catalog.char_length(COALESCE(updated_by, ''::text)) <= 200)
);

CREATE TABLE public.report_exports (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    requested_by text NOT NULL,
    source_kind text NOT NULL,
    report_key text,
    definition_id uuid,
    definition_version integer,
    filters_hash text NOT NULL,
    format text NOT NULL,
    status text DEFAULT 'pendente'::text NOT NULL,
    row_count integer,
    byte_size bigint,
    sha256 text,
    storage_key text,
    expires_at timestamp with time zone,
    idempotency_key text,
    request_fingerprint text,
    error_code text,
    finished_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT report_exports_pkey PRIMARY KEY (id),
    CONSTRAINT report_exports_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT report_exports_idempotency_key UNIQUE (tenant_id, company_id, requested_by, idempotency_key),
    CONSTRAINT report_exports_definition_version_fkey FOREIGN KEY (tenant_id, company_id, definition_id, definition_version)
      REFERENCES public.report_definition_versions (tenant_id, company_id, definition_id, version) ON DELETE RESTRICT,
    CONSTRAINT report_exports_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT report_exports_requester_check CHECK (pg_catalog.btrim(requested_by) <> ''::text AND pg_catalog.char_length(requested_by) <= 200),
    CONSTRAINT report_exports_source_check CHECK (
      (source_kind = 'biblioteca'::text AND report_key IS NOT NULL AND definition_id IS NULL AND definition_version IS NULL)
      OR (source_kind = 'personalizado'::text AND report_key IS NULL AND definition_id IS NOT NULL AND definition_version IS NOT NULL)),
    CONSTRAINT report_exports_report_key_check CHECK (report_key IS NULL OR report_key ~ '^[a-z][a-z0-9_]{2,60}$'::text),
    CONSTRAINT report_exports_filters_hash_check CHECK (filters_hash ~ '^[0-9a-f]{64}$'::text),
    CONSTRAINT report_exports_format_check CHECK (format = ANY (ARRAY['csv'::text, 'xlsx'::text, 'pdf'::text])),
    CONSTRAINT report_exports_status_check CHECK (status = ANY (ARRAY['pendente'::text, 'gerando'::text, 'pronto'::text, 'falhou'::text, 'expirado'::text])),
    CONSTRAINT report_exports_counts_check CHECK ((row_count IS NULL OR row_count >= 0) AND (byte_size IS NULL OR byte_size >= 0)),
    CONSTRAINT report_exports_sha256_check CHECK (sha256 IS NULL OR sha256 ~ '^[0-9a-f]{64}$'::text),
    CONSTRAINT report_exports_storage_key_check CHECK (storage_key IS NULL OR (pg_catalog.char_length(storage_key) <= 1024
      AND pg_catalog.starts_with(storage_key, (((('tenants/'::text || tenant_id) || '/companies/'::text) || company_id) || '/'::text)))),
    CONSTRAINT report_exports_ready_check CHECK ((status <> 'pronto'::text) OR (sha256 IS NOT NULL AND storage_key IS NOT NULL AND byte_size IS NOT NULL
      AND row_count IS NOT NULL AND expires_at IS NOT NULL AND finished_at IS NOT NULL)),
    CONSTRAINT report_exports_failed_check CHECK ((status <> 'falhou'::text) OR (error_code IS NOT NULL AND finished_at IS NOT NULL)),
    CONSTRAINT report_exports_error_code_check CHECK (error_code IS NULL OR error_code ~ '^[A-Z][A-Z0-9_]{2,80}$'::text),
    CONSTRAINT report_exports_idempotency_check CHECK ((idempotency_key IS NULL) = (request_fingerprint IS NULL)
      AND (idempotency_key IS NULL OR pg_catalog.char_length(idempotency_key) BETWEEN 16 AND 128)
      AND (request_fingerprint IS NULL OR request_fingerprint ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT report_exports_author_check CHECK (pg_catalog.btrim(created_by) <> ''::text AND pg_catalog.char_length(created_by) <= 200
      AND pg_catalog.char_length(COALESCE(updated_by, ''::text)) <= 200)
);

CREATE TABLE public.report_schedules (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    owner_id text NOT NULL,
    name text NOT NULL,
    source_kind text NOT NULL,
    report_key text,
    definition_id uuid,
    definition_version integer,
    filters jsonb DEFAULT '{}'::jsonb NOT NULL,
    comparison text DEFAULT 'nenhuma'::text NOT NULL,
    format text NOT NULL,
    frequency text NOT NULL,
    weekday smallint,
    month_day smallint,
    local_time time without time zone NOT NULL,
    time_zone text NOT NULL,
    status text DEFAULT 'aguardando_autorizacao'::text NOT NULL,
    authorization_hash text,
    authorized_by text,
    authorized_at timestamp with time zone,
    suspended_reason text,
    version integer DEFAULT 1 NOT NULL,
    next_occurrence_at timestamp with time zone,
    idempotency_key text,
    request_fingerprint text,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT report_schedules_pkey PRIMARY KEY (id),
    CONSTRAINT report_schedules_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT report_schedules_idempotency_key UNIQUE (tenant_id, company_id, owner_id, idempotency_key),
    CONSTRAINT report_schedules_definition_version_fkey FOREIGN KEY (tenant_id, company_id, definition_id, definition_version)
      REFERENCES public.report_definition_versions (tenant_id, company_id, definition_id, version) ON DELETE RESTRICT,
    CONSTRAINT report_schedules_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT report_schedules_owner_check CHECK (pg_catalog.btrim(owner_id) <> ''::text AND pg_catalog.char_length(owner_id) <= 200),
    CONSTRAINT report_schedules_name_check CHECK (pg_catalog.btrim(name) <> ''::text AND pg_catalog.char_length(name) <= 120),
    CONSTRAINT report_schedules_source_check CHECK (
      (source_kind = 'biblioteca'::text AND report_key IS NOT NULL AND definition_id IS NULL AND definition_version IS NULL)
      OR (source_kind = 'personalizado'::text AND report_key IS NULL AND definition_id IS NOT NULL AND definition_version IS NOT NULL)),
    CONSTRAINT report_schedules_report_key_check CHECK (report_key IS NULL OR report_key ~ '^[a-z][a-z0-9_]{2,60}$'::text),
    CONSTRAINT report_schedules_filters_check CHECK (pg_catalog.jsonb_typeof(filters) = 'object'::text AND pg_catalog.octet_length((filters)::text) <= 8192),
    CONSTRAINT report_schedules_comparison_check CHECK (comparison = ANY (ARRAY['nenhuma'::text, 'periodo_anterior'::text, 'ano_anterior'::text])),
    CONSTRAINT report_schedules_format_check CHECK (format = ANY (ARRAY['csv'::text, 'xlsx'::text, 'pdf'::text])),
    CONSTRAINT report_schedules_frequency_check CHECK (
      (frequency = 'diaria'::text AND weekday IS NULL AND month_day IS NULL)
      OR (frequency = 'semanal'::text AND weekday IS NOT NULL AND weekday BETWEEN 1 AND 7 AND month_day IS NULL)
      OR (frequency = 'mensal'::text AND month_day IS NOT NULL AND month_day BETWEEN 1 AND 28 AND weekday IS NULL)),
    CONSTRAINT report_schedules_local_time_check CHECK (pg_catalog.date_part('second'::text, local_time) = (0)::double precision),
    CONSTRAINT report_schedules_time_zone_check CHECK (pg_catalog.char_length(time_zone) <= 64 AND time_zone ~ '^[A-Za-z][A-Za-z0-9_+-]*(/[A-Za-z0-9_+-]+){0,2}$'::text),
    CONSTRAINT report_schedules_status_check CHECK (status = ANY (ARRAY['aguardando_autorizacao'::text, 'ativo'::text, 'pausado'::text, 'suspenso'::text, 'encerrado'::text])),
    CONSTRAINT report_schedules_authorization_check CHECK ((authorization_hash IS NULL) = (authorized_by IS NULL) AND (authorized_by IS NULL) = (authorized_at IS NULL)
      AND (authorization_hash IS NULL OR authorization_hash ~ '^[0-9a-f]{64}$'::text)
      AND pg_catalog.char_length(COALESCE(authorized_by, ''::text)) <= 200),
    CONSTRAINT report_schedules_awaiting_check CHECK ((status <> 'aguardando_autorizacao'::text) OR authorization_hash IS NULL),
    CONSTRAINT report_schedules_active_check CHECK ((status <> 'ativo'::text) OR (authorization_hash IS NOT NULL AND next_occurrence_at IS NOT NULL)),
    CONSTRAINT report_schedules_suspended_check CHECK ((status <> 'suspenso'::text) OR suspended_reason IS NOT NULL),
    CONSTRAINT report_schedules_suspended_reason_check CHECK (suspended_reason IS NULL OR (pg_catalog.btrim(suspended_reason) <> ''::text AND pg_catalog.char_length(suspended_reason) <= 500)),
    CONSTRAINT report_schedules_version_check CHECK (version >= 1),
    CONSTRAINT report_schedules_idempotency_check CHECK ((idempotency_key IS NULL) = (request_fingerprint IS NULL)
      AND (idempotency_key IS NULL OR pg_catalog.char_length(idempotency_key) BETWEEN 16 AND 128)
      AND (request_fingerprint IS NULL OR request_fingerprint ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT report_schedules_author_check CHECK (pg_catalog.btrim(created_by) <> ''::text AND pg_catalog.char_length(created_by) <= 200
      AND pg_catalog.char_length(COALESCE(updated_by, ''::text)) <= 200)
);

CREATE TABLE public.report_schedule_recipients (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    schedule_id uuid NOT NULL,
    schedule_version integer NOT NULL,
    user_id text NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT report_schedule_recipients_pkey PRIMARY KEY (id),
    CONSTRAINT report_schedule_recipients_once_key UNIQUE (tenant_id, company_id, schedule_id, schedule_version, user_id),
    CONSTRAINT report_schedule_recipients_schedule_fkey FOREIGN KEY (tenant_id, company_id, schedule_id)
      REFERENCES public.report_schedules (tenant_id, company_id, id) ON DELETE RESTRICT,
    CONSTRAINT report_schedule_recipients_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT report_schedule_recipients_version_check CHECK (schedule_version >= 1),
    CONSTRAINT report_schedule_recipients_user_check CHECK (pg_catalog.btrim(user_id) <> ''::text AND pg_catalog.char_length(user_id) <= 200),
    CONSTRAINT report_schedule_recipients_author_check CHECK (pg_catalog.btrim(created_by) <> ''::text AND pg_catalog.char_length(created_by) <= 200)
);

CREATE TABLE public.report_schedule_events (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    schedule_id uuid NOT NULL,
    kind text NOT NULL,
    actor_id text NOT NULL,
    schedule_version integer NOT NULL,
    preview_hash text,
    reason text,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT report_schedule_events_pkey PRIMARY KEY (id),
    CONSTRAINT report_schedule_events_schedule_fkey FOREIGN KEY (tenant_id, company_id, schedule_id)
      REFERENCES public.report_schedules (tenant_id, company_id, id) ON DELETE RESTRICT,
    CONSTRAINT report_schedule_events_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT report_schedule_events_kind_check CHECK (kind = ANY (ARRAY['criado'::text, 'editado'::text, 'autorizado'::text, 'pausado'::text, 'retomado'::text, 'suspenso'::text, 'encerrado'::text])),
    CONSTRAINT report_schedule_events_actor_check CHECK (pg_catalog.btrim(actor_id) <> ''::text AND pg_catalog.char_length(actor_id) <= 200),
    CONSTRAINT report_schedule_events_version_check CHECK (schedule_version >= 1),
    CONSTRAINT report_schedule_events_preview_hash_check CHECK (preview_hash IS NULL OR preview_hash ~ '^[0-9a-f]{64}$'::text),
    CONSTRAINT report_schedule_events_authorized_check CHECK ((kind <> 'autorizado'::text) OR preview_hash IS NOT NULL),
    CONSTRAINT report_schedule_events_suspended_check CHECK ((kind <> 'suspenso'::text) OR reason IS NOT NULL),
    CONSTRAINT report_schedule_events_reason_check CHECK (reason IS NULL OR (pg_catalog.btrim(reason) <> ''::text AND pg_catalog.char_length(reason) <= 500)),
    CONSTRAINT report_schedule_events_author_check CHECK (pg_catalog.btrim(created_by) <> ''::text AND pg_catalog.char_length(created_by) <= 200)
);

CREATE TABLE public.report_deliveries (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    schedule_id uuid NOT NULL,
    schedule_version integer NOT NULL,
    occurrence_key text NOT NULL,
    recipient_user_id text NOT NULL,
    status text NOT NULL,
    reason text,
    export_id uuid,
    provider text,
    provider_message_id text,
    body_sha256 text,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT report_deliveries_pkey PRIMARY KEY (id),
    CONSTRAINT report_deliveries_once_key UNIQUE (tenant_id, company_id, schedule_id, occurrence_key, recipient_user_id),
    CONSTRAINT report_deliveries_schedule_fkey FOREIGN KEY (tenant_id, company_id, schedule_id)
      REFERENCES public.report_schedules (tenant_id, company_id, id) ON DELETE RESTRICT,
    CONSTRAINT report_deliveries_export_fkey FOREIGN KEY (tenant_id, company_id, export_id)
      REFERENCES public.report_exports (tenant_id, company_id, id) ON DELETE RESTRICT,
    CONSTRAINT report_deliveries_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT report_deliveries_version_check CHECK (schedule_version >= 1),
    CONSTRAINT report_deliveries_occurrence_check CHECK (occurrence_key ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}$'::text),
    CONSTRAINT report_deliveries_recipient_check CHECK (pg_catalog.btrim(recipient_user_id) <> ''::text AND pg_catalog.char_length(recipient_user_id) <= 200),
    CONSTRAINT report_deliveries_status_check CHECK (status = ANY (ARRAY['enviada'::text, 'pulada'::text, 'falhou'::text, 'incerta'::text])),
    CONSTRAINT report_deliveries_reason_check CHECK (reason IS NULL OR (pg_catalog.btrim(reason) <> ''::text AND pg_catalog.char_length(reason) <= 200)),
    CONSTRAINT report_deliveries_reason_required_check CHECK ((status <> ALL (ARRAY['pulada'::text, 'falhou'::text])) OR reason IS NOT NULL),
    CONSTRAINT report_deliveries_sent_check CHECK ((status <> 'enviada'::text) OR (provider IS NOT NULL AND provider_message_id IS NOT NULL AND body_sha256 IS NOT NULL)),
    CONSTRAINT report_deliveries_provider_check CHECK ((provider IS NULL OR provider ~ '^[a-z][a-z0-9_]{1,39}$'::text)
      AND pg_catalog.char_length(COALESCE(provider_message_id, ''::text)) <= 200),
    CONSTRAINT report_deliveries_body_sha256_check CHECK (body_sha256 IS NULL OR body_sha256 ~ '^[0-9a-f]{64}$'::text),
    CONSTRAINT report_deliveries_author_check CHECK (pg_catalog.btrim(created_by) <> ''::text AND pg_catalog.char_length(created_by) <= 200)
);

COMMENT ON TABLE public.report_definitions IS 'F6-B1: relatório personalizado do construtor (D1). Apagar = arquivar (archived_at). ADR-0009 §2.7.';
COMMENT ON TABLE public.report_definition_versions IS 'F6-B1: versões da definição, só inserção. ADR-0009 §2.7.';
COMMENT ON TABLE public.report_saved_views IS 'F6-B1: visão salva (filtros + comparação) de um relatório da biblioteca OU de uma definição; roda com o acesso de quem abre. ADR-0009 §2.6 e §2.7.';
COMMENT ON TABLE public.report_exports IS 'F6-B1: pedidos de exportação (D2). Pronto exige sha256, chave do objeto (prefixo do inquilino e da empresa), bytes, linhas e expiração. ADR-0009 §2.8.';
COMMENT ON TABLE public.report_schedules IS 'F6-B1: envio agendado (E1) com autorização vinculada ao hash da prévia. ADR-0009 §2.9.';
COMMENT ON TABLE public.report_schedule_recipients IS 'F6-B1: destinatários por versão do agendamento (só inserção, até 20 por versão). ADR-0009 §2.9.';
COMMENT ON TABLE public.report_schedule_events IS 'F6-B1: linha do tempo do agendamento, só inserção. ADR-0009 §2.9.';
COMMENT ON TABLE public.report_deliveries IS 'F6-B1: entregas, só inserção; uma por (agendamento, ocorrência, destinatário). ADR-0009 §2.9.';
COMMENT ON COLUMN public.report_deliveries.occurrence_key IS 'F6-B1: ocorrência no fuso do agendamento, AAAA-MM-DDTHH:MM local.';
COMMENT ON COLUMN public.report_exports.filters_hash IS 'F6-B1: SHA-256 (hex) dos filtros normalizados; a trilha guarda filtros e hash, nunca linhas.';

-- 3. Índices de leitura --------------------------------------------------------------------------------------------

CREATE UNIQUE INDEX report_definitions_owner_name_key ON public.report_definitions USING btree (tenant_id, company_id, owner_id, pg_catalog.lower(name)) WHERE (archived_at IS NULL);
CREATE INDEX idx_report_definitions_owner ON public.report_definitions USING btree (tenant_id, company_id, owner_id, archived_at);
CREATE INDEX idx_report_saved_views_owner ON public.report_saved_views USING btree (tenant_id, company_id, owner_id, archived_at);
CREATE INDEX idx_report_exports_requested ON public.report_exports USING btree (tenant_id, company_id, requested_by, created_at DESC, id DESC);
CREATE INDEX idx_report_exports_ready_expiry ON public.report_exports USING btree (status, expires_at) WHERE (status = 'pronto'::text);
CREATE INDEX idx_report_schedules_due ON public.report_schedules USING btree (status, next_occurrence_at) WHERE (status = 'ativo'::text);
CREATE INDEX idx_report_schedule_events_schedule ON public.report_schedule_events USING btree (tenant_id, company_id, schedule_id, created_at, id);

-- 4. Só inserção e limite de destinatários -------------------------------------------------------------------------

CREATE TRIGGER trg_report_definition_versions_append_only BEFORE UPDATE OR DELETE ON public.report_definition_versions
  FOR EACH ROW EXECUTE FUNCTION dz23_private.report_reject_mutation();
CREATE TRIGGER trg_report_definition_versions_no_truncate BEFORE TRUNCATE ON public.report_definition_versions
  FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.report_reject_mutation();
CREATE TRIGGER trg_report_schedule_recipients_append_only BEFORE UPDATE OR DELETE ON public.report_schedule_recipients
  FOR EACH ROW EXECUTE FUNCTION dz23_private.report_reject_mutation();
CREATE TRIGGER trg_report_schedule_recipients_no_truncate BEFORE TRUNCATE ON public.report_schedule_recipients
  FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.report_reject_mutation();
CREATE TRIGGER trg_report_schedule_events_append_only BEFORE UPDATE OR DELETE ON public.report_schedule_events
  FOR EACH ROW EXECUTE FUNCTION dz23_private.report_reject_mutation();
CREATE TRIGGER trg_report_schedule_events_no_truncate BEFORE TRUNCATE ON public.report_schedule_events
  FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.report_reject_mutation();
CREATE TRIGGER trg_report_deliveries_append_only BEFORE UPDATE OR DELETE ON public.report_deliveries
  FOR EACH ROW EXECUTE FUNCTION dz23_private.report_reject_mutation();
CREATE TRIGGER trg_report_deliveries_no_truncate BEFORE TRUNCATE ON public.report_deliveries
  FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.report_reject_mutation();
CREATE TRIGGER trg_report_schedule_recipients_limit BEFORE INSERT ON public.report_schedule_recipients
  FOR EACH ROW EXECUTE FUNCTION dz23_private.report_schedule_recipients_limit();

-- 5. RLS e privilégios ---------------------------------------------------------------------------------------------

ALTER TABLE public.report_definitions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.report_definitions FORCE ROW LEVEL SECURITY;
CREATE POLICY report_definitions_app_select ON public.report_definitions FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY report_definitions_app_insert ON public.report_definitions FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY report_definitions_app_update ON public.report_definitions FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY report_definitions_migrator ON public.report_definitions TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.report_definition_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.report_definition_versions FORCE ROW LEVEL SECURITY;
CREATE POLICY report_definition_versions_app_select ON public.report_definition_versions FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY report_definition_versions_app_insert ON public.report_definition_versions FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY report_definition_versions_migrator ON public.report_definition_versions TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.report_saved_views ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.report_saved_views FORCE ROW LEVEL SECURITY;
CREATE POLICY report_saved_views_app_select ON public.report_saved_views FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY report_saved_views_app_insert ON public.report_saved_views FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY report_saved_views_app_update ON public.report_saved_views FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY report_saved_views_migrator ON public.report_saved_views TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.report_exports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.report_exports FORCE ROW LEVEL SECURITY;
CREATE POLICY report_exports_app_select ON public.report_exports FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY report_exports_app_insert ON public.report_exports FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY report_exports_app_update ON public.report_exports FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY report_exports_migrator ON public.report_exports TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.report_schedules ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.report_schedules FORCE ROW LEVEL SECURITY;
CREATE POLICY report_schedules_app_select ON public.report_schedules FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY report_schedules_app_insert ON public.report_schedules FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY report_schedules_app_update ON public.report_schedules FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY report_schedules_migrator ON public.report_schedules TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.report_schedule_recipients ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.report_schedule_recipients FORCE ROW LEVEL SECURITY;
CREATE POLICY report_schedule_recipients_app_select ON public.report_schedule_recipients FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY report_schedule_recipients_app_insert ON public.report_schedule_recipients FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY report_schedule_recipients_migrator ON public.report_schedule_recipients TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.report_schedule_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.report_schedule_events FORCE ROW LEVEL SECURITY;
CREATE POLICY report_schedule_events_app_select ON public.report_schedule_events FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY report_schedule_events_app_insert ON public.report_schedule_events FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY report_schedule_events_migrator ON public.report_schedule_events TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.report_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.report_deliveries FORCE ROW LEVEL SECURITY;
CREATE POLICY report_deliveries_app_select ON public.report_deliveries FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY report_deliveries_app_insert ON public.report_deliveries FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY report_deliveries_migrator ON public.report_deliveries TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Os privilégios padrão do esquema dão SELECT/INSERT/UPDATE/DELETE ao dz23_app em tabela nova: tira tudo antes do mínimo.
REVOKE ALL ON TABLE public.report_definitions FROM PUBLIC;
REVOKE ALL ON TABLE public.report_definitions FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.report_definition_versions FROM PUBLIC;
REVOKE ALL ON TABLE public.report_definition_versions FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.report_saved_views FROM PUBLIC;
REVOKE ALL ON TABLE public.report_saved_views FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.report_exports FROM PUBLIC;
REVOKE ALL ON TABLE public.report_exports FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.report_schedules FROM PUBLIC;
REVOKE ALL ON TABLE public.report_schedules FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.report_schedule_recipients FROM PUBLIC;
REVOKE ALL ON TABLE public.report_schedule_recipients FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.report_schedule_events FROM PUBLIC;
REVOKE ALL ON TABLE public.report_schedule_events FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.report_deliveries FROM PUBLIC;
REVOKE ALL ON TABLE public.report_deliveries FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;

GRANT SELECT, INSERT ON TABLE public.report_definitions TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.report_definition_versions TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.report_saved_views TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.report_exports TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.report_schedules TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.report_schedule_recipients TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.report_schedule_events TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.report_deliveries TO dz23_app;
-- UPDATE só nas colunas que os serviços mudam (D1, D2, E1); nunca id, escopo, dono, autoria, fonte ou chave de envio.
GRANT UPDATE (name, description, dataset_key, definition, version, visibility, archived_at, updated_at, updated_by) ON TABLE public.report_definitions TO dz23_app;
GRANT UPDATE (name, filters, comparison, visibility, version, archived_at, updated_at, updated_by) ON TABLE public.report_saved_views TO dz23_app;
GRANT UPDATE (status, row_count, byte_size, sha256, storage_key, expires_at, error_code, finished_at, updated_at, updated_by) ON TABLE public.report_exports TO dz23_app;
GRANT UPDATE (name, definition_version, filters, comparison, format, frequency, weekday, month_day, local_time, time_zone, status, authorization_hash, authorized_by, authorized_at, suspended_reason, version, next_occurrence_at, updated_at, updated_by) ON TABLE public.report_schedules TO dz23_app;

-- 6. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ----------------------------------------------
DO $f6b1_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_mutable text[] := ARRAY['report_definitions', 'report_saved_views', 'report_exports', 'report_schedules'];
  v_append_only text[] := ARRAY['report_definition_versions', 'report_schedule_recipients', 'report_schedule_events', 'report_deliveries'];
  v_protected text[] := ARRAY['id', 'tenant_id', 'company_id', 'owner_id', 'requested_by', 'created_at', 'created_by', 'source_kind', 'report_key',
    'definition_id', 'idempotency_key', 'request_fingerprint', 'target_kind', 'filters_hash'];
  v_name text;
  v_table pg_catalog.regclass;
  v_policies text[];
  v_role text;
  v_privilege text;
  v_trigger text;
  v_column text;
  v_function pg_catalog.regprocedure;
BEGIN
  FOREACH v_name IN ARRAY v_mutable || v_append_only LOOP
    v_table := pg_catalog.to_regclass('public.' || v_name);
    IF v_table IS NULL OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c WHERE c.oid = v_table AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F6_RELATORIOS_RLS_MISSING:%', v_name;
    END IF;
    v_policies := ARRAY[v_name || '_app_select', v_name || '_app_insert', v_name || '_migrator'];
    IF v_name = ANY (v_mutable) THEN
      v_policies := v_policies || (v_name || '_app_update');
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS p WHERE p.polrelid = v_table AND NOT (p.polname = ANY (v_policies)))
       OR (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p WHERE p.polrelid = v_table AND p.polname = ANY (v_policies)) <> pg_catalog.array_length(v_policies, 1) THEN
      RAISE EXCEPTION 'DZ23_F6_RELATORIOS_POLICY:%', v_name;
    END IF;
    -- Um privilégio por chamada (FIX-O9 item 21: lista separada por vírgula = "qualquer um").
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      FOREACH v_privilege IN ARRAY ARRAY['DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
        IF pg_catalog.has_table_privilege(v_role, v_table, v_privilege)
           OR (v_privilege = 'REFERENCES' AND pg_catalog.has_any_column_privilege(v_role, v_table, v_privilege)) THEN
          RAISE EXCEPTION 'DZ23_F6_RELATORIOS_PRIVILEGE:%:%:%', v_name, v_role, v_privilege;
        END IF;
      END LOOP;
      IF v_role <> 'dz23_app' AND (pg_catalog.has_any_column_privilege(v_role, v_table, 'SELECT') OR pg_catalog.has_any_column_privilege(v_role, v_table, 'INSERT')
                                    OR pg_catalog.has_any_column_privilege(v_role, v_table, 'UPDATE')) THEN
        RAISE EXCEPTION 'DZ23_F6_RELATORIOS_PRIVILEGE:%:%:leitura', v_name, v_role;
      END IF;
    END LOOP;
    IF NOT pg_catalog.has_table_privilege('dz23_app', v_table, 'SELECT') OR NOT pg_catalog.has_table_privilege('dz23_app', v_table, 'INSERT') THEN
      RAISE EXCEPTION 'DZ23_F6_RELATORIOS_PRIVILEGE:%:dz23_app:acesso-minimo', v_name;
    END IF;
    -- UPDATE: nunca na tabela inteira; nas editáveis só por coluna (e nunca nas protegidas); nas de histórico, nenhum.
    IF pg_catalog.has_table_privilege('dz23_app', v_table, 'UPDATE')
       OR (v_name = ANY (v_append_only) AND pg_catalog.has_any_column_privilege('dz23_app', v_table, 'UPDATE'))
       OR (v_name = ANY (v_mutable) AND NOT pg_catalog.has_any_column_privilege('dz23_app', v_table, 'UPDATE')) THEN
      RAISE EXCEPTION 'DZ23_F6_RELATORIOS_PRIVILEGE:%:dz23_app:UPDATE-tabela', v_name;
    END IF;
    FOR v_column IN
      SELECT a.attname::text FROM pg_catalog.pg_attribute AS a
       WHERE a.attrelid = v_table AND a.attnum > 0 AND NOT a.attisdropped AND a.attname::text = ANY (v_protected)
    LOOP
      IF pg_catalog.has_column_privilege('dz23_app', v_table, v_column, 'UPDATE') THEN
        RAISE EXCEPTION 'DZ23_F6_RELATORIOS_PRIVILEGE:%:dz23_app:UPDATE:%', v_name, v_column;
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_catalog.aclexplode((SELECT c.relacl FROM pg_catalog.pg_class AS c WHERE c.oid = v_table)) AS acl WHERE acl.grantee = 0) THEN
      RAISE EXCEPTION 'DZ23_F6_RELATORIOS_PRIVILEGE:%:PUBLIC', v_name;
    END IF;
    IF v_name = ANY (v_append_only) THEN
      FOREACH v_trigger IN ARRAY ARRAY['trg_' || v_name || '_append_only', 'trg_' || v_name || '_no_truncate'] LOOP
        IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t
                        WHERE t.tgrelid = v_table AND t.tgname = v_trigger AND NOT t.tgisinternal AND t.tgenabled <> 'D'
                          AND t.tgfoid = 'dz23_private.report_reject_mutation()'::pg_catalog.regprocedure) THEN
          RAISE EXCEPTION 'DZ23_F6_RELATORIOS_TRIGGER_MISSING:%:%', v_name, v_trigger;
        END IF;
      END LOOP;
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t
                  WHERE t.tgrelid = 'public.report_schedule_recipients'::pg_catalog.regclass AND t.tgname = 'trg_report_schedule_recipients_limit'
                    AND NOT t.tgisinternal AND t.tgenabled <> 'D'
                    AND t.tgfoid = 'dz23_private.report_schedule_recipients_limit()'::pg_catalog.regprocedure) THEN
    RAISE EXCEPTION 'DZ23_F6_RELATORIOS_TRIGGER_MISSING:%:%', 'report_schedule_recipients', 'trg_report_schedule_recipients_limit';
  END IF;
  -- As funções de gatilho: dono dz23_migrator, SECURITY INVOKER, search_path fixo, nada para PUBLIC nem para outro papel.
  FOREACH v_function IN ARRAY ARRAY['dz23_private.report_reject_mutation()'::pg_catalog.regprocedure,
                                    'dz23_private.report_schedule_recipients_limit()'::pg_catalog.regprocedure] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function AND p.proowner = v_migrator AND NOT p.prosecdef
         AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)
         AND (p.proacl IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee <> p.proowner))) THEN
      RAISE EXCEPTION 'DZ23_F6_RELATORIOS_FUNCTION_UNSAFE:%', v_function;
    END IF;
  END LOOP;
  -- Dono (proowner) de TODA função prosecdef dos esquemas da aplicação: dz23_migrator.
  SELECT pg_catalog.format('%I.%I(%s)', n.nspname, p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid))
    INTO v_name
    FROM pg_catalog.pg_proc AS p
    JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
   WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')
     AND p.proowner IS DISTINCT FROM v_migrator
   LIMIT 1;
  IF v_name IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F6_RELATORIOS_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f6b1_check$;

SET LOCAL search_path TO DEFAULT;
