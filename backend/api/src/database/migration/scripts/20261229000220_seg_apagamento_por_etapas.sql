-- SEG-13: o apagamento a pedido do titular termina mesmo que a memória da Sofia ou o armazenamento de arquivos falhe no meio.
-- Migração para a frente; roda na transação do motor, como dz23_migrator.
--
-- public.privacy_erase_jobs: o que ainda falta apagar: as mensagens de uma conversa grande (conversation_ids, em lotes), itens da memória e
-- arquivos. Antes de concluir, o apagamento é conferido no banco (conversation_ids e record_ids),
-- com a situação (incompleto | concluido), as tentativas e a hora da próxima. A linha sai do pedido do titular (request_id) ou do
-- "esquecer" da Sofia (sem pedido). party_ids: os cadastros a que as conversas pertenciam, para cada tentativa conferir se há processo
-- aberto (R-SEG-19). Ao concluir, os identificadores saem da linha: fica só que foi feito e quando.
--
-- public.privacy_erase_doubts: o que pode ser do titular, mas não dá para ter certeza (número também de outro cadastro, parecido ou só
-- digitado, processo de outra pessoa, telefone que não dá para ler, registro antigo sem empresa). Cada linha espera a decisão de quem trata os
-- pedidos: apagar ou manter. O pedido só é concluído sem nenhuma em aberto. Decidida, não guarda telefone nem lista.
--
-- inbox_messages ganha o índice pelo identificador do provedor: é por ele que se acha a cópia da mesma conversa.
--
-- RLS: ENABLE + FORCE, só a empresa da sessão; tarefa concluída e dúvida decidida não mudam mais. dz23_app sem DELETE.
-- Dados: a migração não altera nenhuma linha. Reversão manual: scripts/down/20261229000220_seg_apagamento_por_etapas.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $segerase_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_APAGAMENTO_MIGRATION_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$segerase_role$;

CREATE TABLE public.privacy_erase_jobs (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    request_id uuid,
    message_ids jsonb DEFAULT '[]'::jsonb NOT NULL,
    customer_id text,
    party_ids jsonb DEFAULT '[]'::jsonb NOT NULL,
    memory_pending boolean NOT NULL,
    memory_checked boolean DEFAULT true NOT NULL,
    conversation_ids jsonb DEFAULT '[]'::jsonb NOT NULL,
    record_ids jsonb DEFAULT '[]'::jsonb NOT NULL,
    erased integer DEFAULT 0 NOT NULL,
    file_ids jsonb DEFAULT '[]'::jsonb NOT NULL,
    status text DEFAULT 'incompleto'::text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    next_attempt_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    last_error_code text,
    response text,
    legal_basis text,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    completed_at timestamp with time zone,
    CONSTRAINT privacy_erase_jobs_pkey PRIMARY KEY (id),
    CONSTRAINT privacy_erase_jobs_request_key UNIQUE (tenant_id, company_id, request_id),
    CONSTRAINT privacy_erase_jobs_request_fkey FOREIGN KEY (tenant_id, company_id, request_id)
      REFERENCES public.privacy_subject_requests(tenant_id, company_id, id),
    CONSTRAINT privacy_erase_jobs_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT privacy_erase_jobs_lists_check CHECK (pg_catalog.jsonb_typeof(message_ids) = 'array' AND pg_catalog.jsonb_typeof(file_ids) = 'array'
      AND pg_catalog.jsonb_typeof(party_ids) = 'array' AND pg_catalog.jsonb_typeof(conversation_ids) = 'array' AND pg_catalog.jsonb_typeof(record_ids) = 'array'),
    CONSTRAINT privacy_erase_jobs_attempts_check CHECK (attempts >= 0 AND erased >= 0),
    CONSTRAINT privacy_erase_jobs_error_check CHECK (last_error_code IS NULL OR last_error_code ~ '^[A-Z_]{3,60}$'),
    CONSTRAINT privacy_erase_jobs_text_check CHECK (pg_catalog.char_length(created_by) BETWEEN 1 AND 200
      AND (response IS NULL OR pg_catalog.char_length(response) <= 10000) AND (legal_basis IS NULL OR pg_catalog.char_length(legal_basis) <= 300)),
    CONSTRAINT privacy_erase_jobs_status_check CHECK ((status = 'incompleto' AND completed_at IS NULL)
      OR (status = 'concluido' AND completed_at IS NOT NULL AND NOT memory_pending AND customer_id IS NULL AND party_ids = '[]'::jsonb
          AND message_ids = '[]'::jsonb AND file_ids = '[]'::jsonb AND conversation_ids = '[]'::jsonb AND record_ids = '[]'::jsonb))
);
COMMENT ON TABLE public.privacy_erase_jobs IS 'SEG-13: o que falta apagar de um pedido do titular (mensagens em lotes, memória da Sofia e arquivos); concluída, não guarda identificador.';
CREATE INDEX privacy_erase_jobs_due_idx ON public.privacy_erase_jobs USING btree (tenant_id, company_id, next_attempt_at) WHERE (status = 'incompleto'::text);

ALTER TABLE public.privacy_erase_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.privacy_erase_jobs FORCE ROW LEVEL SECURITY;
CREATE POLICY privacy_erase_jobs_app_select ON public.privacy_erase_jobs FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY privacy_erase_jobs_app_insert ON public.privacy_erase_jobs FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY privacy_erase_jobs_app_update ON public.privacy_erase_jobs FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)) AND (status = 'incompleto'::text))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY privacy_erase_jobs_migrator ON public.privacy_erase_jobs TO dz23_migrator USING (true) WITH CHECK (true);

REVOKE ALL ON TABLE public.privacy_erase_jobs FROM PUBLIC;
REVOKE ALL ON TABLE public.privacy_erase_jobs FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.privacy_erase_jobs TO dz23_app;
GRANT UPDATE (message_ids, customer_id, party_ids, memory_pending, memory_checked, conversation_ids, record_ids, erased, file_ids, status, attempts, next_attempt_at, last_error_code, response, legal_basis, updated_at, completed_at)
  ON TABLE public.privacy_erase_jobs TO dz23_app;

CREATE TABLE public.privacy_erase_doubts (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    request_id uuid NOT NULL,
    party_id text NOT NULL,
    kind text NOT NULL,
    reason text NOT NULL,
    label text,
    conversation_ids jsonb DEFAULT '[]'::jsonb NOT NULL,
    record_ids jsonb DEFAULT '[]'::jsonb NOT NULL,
    sofia_ids jsonb DEFAULT '[]'::jsonb NOT NULL,
    decision text,
    decided_by text,
    decided_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    CONSTRAINT privacy_erase_doubts_pkey PRIMARY KEY (id),
    CONSTRAINT privacy_erase_doubts_request_fkey FOREIGN KEY (tenant_id, company_id, request_id)
      REFERENCES public.privacy_subject_requests(tenant_id, company_id, id),
    CONSTRAINT privacy_erase_doubts_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200
      AND pg_catalog.char_length(party_id) BETWEEN 1 AND 200),
    CONSTRAINT privacy_erase_doubts_kind_check CHECK (kind IN ('conversa', 'telefone', 'registro')),
    CONSTRAINT privacy_erase_doubts_reason_check CHECK (reason IN ('outro_cadastro', 'numero_parecido', 'numero_digitado', 'numero_informado', 'guarda', 'telefone_ilegivel', 'sem_empresa')),
    CONSTRAINT privacy_erase_doubts_lists_check CHECK (pg_catalog.jsonb_typeof(conversation_ids) = 'array' AND pg_catalog.jsonb_typeof(record_ids) = 'array' AND pg_catalog.jsonb_typeof(sofia_ids) = 'array'),
    CONSTRAINT privacy_erase_doubts_label_check CHECK (label IS NULL OR pg_catalog.char_length(label) <= 200),
    CONSTRAINT privacy_erase_doubts_decision_check CHECK ((decision IS NULL AND decided_by IS NULL AND decided_at IS NULL)
      OR (decision IN ('apagar', 'manter') AND decided_by IS NOT NULL AND decided_at IS NOT NULL AND pg_catalog.char_length(decided_by) BETWEEN 1 AND 200
          AND label IS NULL AND conversation_ids = '[]'::jsonb AND record_ids = '[]'::jsonb AND sofia_ids = '[]'::jsonb))
);
COMMENT ON TABLE public.privacy_erase_doubts IS 'SEG-13: o que pode ser do titular e espera a decisão de quem trata o pedido; decidida, não guarda telefone nem lista.';
CREATE INDEX privacy_erase_doubts_request_idx ON public.privacy_erase_doubts USING btree (tenant_id, company_id, request_id);

ALTER TABLE public.privacy_erase_doubts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.privacy_erase_doubts FORCE ROW LEVEL SECURITY;
CREATE POLICY privacy_erase_doubts_app_select ON public.privacy_erase_doubts FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY privacy_erase_doubts_app_insert ON public.privacy_erase_doubts FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY privacy_erase_doubts_app_update ON public.privacy_erase_doubts FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)) AND (decision IS NULL))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY privacy_erase_doubts_migrator ON public.privacy_erase_doubts TO dz23_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON TABLE public.privacy_erase_doubts FROM PUBLIC;
REVOKE ALL ON TABLE public.privacy_erase_doubts FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.privacy_erase_doubts TO dz23_app;
GRANT UPDATE (label, conversation_ids, record_ids, sofia_ids, decision, decided_by, decided_at) ON TABLE public.privacy_erase_doubts TO dz23_app;

CREATE INDEX inbox_messages_provider_message_idx ON public.inbox_messages USING btree (tenant_id, company_id, provider_message_id) WHERE (provider_message_id IS NOT NULL);

-- Conferência final. Se algo sobrar ou faltar, a migração falha e desfaz tudo.
DO $segerase_check$
DECLARE
  runtime_role text;
  privilege text;
  target text;
BEGIN
  FOREACH target IN ARRAY ARRAY['public.privacy_erase_jobs', 'public.privacy_erase_doubts'] LOOP
  IF NOT (SELECT relrowsecurity AND relforcerowsecurity FROM pg_catalog.pg_class WHERE oid = target::regclass)
     OR (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy WHERE polrelid = target::regclass) <> 4 THEN
    RAISE EXCEPTION 'DZ23_SEG_APAGAMENTO_RLS_MISSING:%', target;
  END IF;
  -- Um privilégio por chamada: a lista separada por vírgula responde verdadeiro com qualquer um deles.
  -- O UPDATE da aplicação é por coluna, então na tabela inteira ela só tem SELECT e INSERT.
  FOREACH privilege IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
    IF pg_catalog.has_table_privilege('dz23_app', target, privilege) <> (privilege IN ('SELECT', 'INSERT')) THEN
      RAISE EXCEPTION 'DZ23_SEG_APAGAMENTO_APP_PRIVILEGE:%:%', target, privilege;
    END IF;
    FOREACH runtime_role IN ARRAY ARRAY['public', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(runtime_role, target, privilege) THEN
        RAISE EXCEPTION 'DZ23_SEG_APAGAMENTO_RUNTIME_ACCESS:%:%:%', target, runtime_role, privilege;
      END IF;
    END LOOP;
  END LOOP;
  IF pg_catalog.has_column_privilege('dz23_app', target, 'request_id', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_SEG_APAGAMENTO_COLUMN_PRIVILEGE:%', target;
  END IF;
  END LOOP;
  IF NOT pg_catalog.has_column_privilege('dz23_app', 'public.privacy_erase_jobs', 'status', 'UPDATE')
     OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.privacy_erase_doubts', 'decision', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_SEG_APAGAMENTO_COLUMN_PRIVILEGE';
  END IF;
END
$segerase_check$;

SET LOCAL search_path TO DEFAULT;
