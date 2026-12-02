-- F2-H3: LGPD do titular (cliente, fornecedor ou transportadora). Migração para a frente; roda na
-- transação do motor, como dz23_migrator. Só cria (2 tabelas, 2 funções, 1 gatilho e índices); não
-- altera tabela existente, não mexe em privilégio de tabela de outra tarefa e não apaga dado.
--
--   - privacy_subject_requests: pedido do titular (LGPD art. 18) com protocolo LGPD-AAAA-000123 único
--     por empresa, tipo, canal, estado e prazo de 15 dias corridos (art. 19, II) gravado e conferido
--     pelo banco (due_at = opened_at + 15 dias). Fechado (concluído ou recusado) tem resposta, quem
--     fechou e quando; aberto não tem.
--   - privacy_retention_records: o MÍNIMO que a lei manda guardar depois da anonimização — nome e
--     documento por venda/pedido (sales_document) e por conta a receber (receivable) da pessoa, com a
--     data até quando fica guardado (guarda fiscal e contábil de 5 anos) e a base legal (LGPD art.
--     16, I). O cadastro (parties) perde nome e documento; só esta tabela os mantém, ligados a cada
--     documento que a lei exige. O app só lê e insere: o registro de guarda não muda nem some.
--   - dz23_private.privacy_purge_party_traces(tenant, empresa, pessoa, documento): limpa o rastro da
--     pessoa JÁ anonimizada que o app não pode alterar por privilégio: apaga as consultas de crédito
--     (credit_checks: resumo do provedor) e esvazia as linhas brutas de planilha importada
--     (data_import_rows: raw, normalized e errors) ligadas a ela (record_id) ou com o documento dela.
--     SECURITY DEFINER porque o app não tem DELETE em credit_checks nem UPDATE de raw (de propósito);
--     a função só age quando a empresa passada é a da transação (as mesmas variáveis do RLS — não dá
--     ao app nada que o RLS já não dê para a empresa) E a pessoa daquela empresa já está anonimizada.
--     Toda leitura e escrita filtra pela empresa explícita (o dono passa pelo RLS).
--
-- Proteções:
--   1. RLS ligado e forçado nas 2 tabelas; políticas <tabela>_app_* pela empresa da transação e
--      <tabela>_migrator. Sem política _app_delete.
--   2. Privilégio mínimo: dz23_app sem DELETE nem TRUNCATE; no pedido, UPDATE só das colunas de
--      andamento (status, pessoa, resposta, base legal, fechamento); na guarda, nada de UPDATE.
--   3. Gatilho de guarda BEFORE UPDATE no pedido (vale até para o dono): chave imutável
--      (PRIVACY_REQUEST_KEY_IMMUTABLE), pessoa só de vazio para preenchida
--      (PRIVACY_REQUEST_PARTY_IMMUTABLE), transição só para a frente
--      (aberto → em_andamento → concluido|recusado; PRIVACY_REQUEST_TRANSITION_INVALID) e fechado é
--      final (PRIVACY_REQUEST_CLOSED); updated_at carimbado pelo banco.
--
-- lock_timeout curto: CREATE TABLE/INDEX/TRIGGER pegam trava rápida em tabela nova; a FK para parties
-- pede SHARE ROW EXCLUSIVE em parties — com fila de bloqueio, falha rápido em vez de parar a API.
-- Reversão manual: scripts/down/20261202001700_f2_lgpd_titular.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_lgpd_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_LGPD_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.parties') IS NULL
     OR pg_catalog.to_regclass('public.credit_checks') IS NULL
     OR pg_catalog.to_regclass('public.data_import_rows') IS NULL
     OR pg_catalog.to_regclass('public.data_import_batches') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F2_LGPD_DEPENDENCY_MISSING'
      USING HINT = 'As migrações 20261202000400_f2_pessoas, 20261202001000_f2_consultas_de_credito e 20261202001400_f2_importacoes precisam estar aplicadas.';
  END IF;
END
$f2_lgpd_role$;

-- 1. Pedidos do titular.
CREATE TABLE public.privacy_subject_requests (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    protocol text NOT NULL,
    party_id uuid,
    requester_name text NOT NULL,
    channel text NOT NULL,
    type text NOT NULL,
    status text DEFAULT 'aberto'::text NOT NULL,
    details text,
    opened_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    due_at timestamp with time zone NOT NULL,
    response text,
    legal_basis text,
    completed_at timestamp with time zone,
    completed_by text,
    idempotency_key text,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text NOT NULL,
    deleted_at timestamp with time zone,
    CONSTRAINT privacy_subject_requests_pkey PRIMARY KEY (id),
    CONSTRAINT privacy_subject_requests_scope_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT privacy_subject_requests_protocol_key UNIQUE (tenant_id, company_id, protocol),
    CONSTRAINT privacy_subject_requests_idempotency_key UNIQUE (tenant_id, company_id, idempotency_key),
    CONSTRAINT privacy_subject_requests_party_fkey FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES public.parties(tenant_id, company_id, id),
    CONSTRAINT privacy_subject_requests_scope_check CHECK (((pg_catalog.char_length(tenant_id) >= 1) AND (pg_catalog.char_length(tenant_id) <= 200) AND (pg_catalog.char_length(company_id) >= 1) AND (pg_catalog.char_length(company_id) <= 200))),
    CONSTRAINT privacy_subject_requests_protocol_check CHECK ((protocol ~ '^LGPD-[0-9]{4}-[0-9]{6}$'::text)),
    CONSTRAINT privacy_subject_requests_type_check CHECK (type IN ('confirmacao', 'acesso', 'correcao', 'anonimizacao', 'portabilidade', 'eliminacao', 'revogacao_consentimento')),
    CONSTRAINT privacy_subject_requests_status_check CHECK (status IN ('aberto', 'em_andamento', 'concluido', 'recusado')),
    CONSTRAINT privacy_subject_requests_channel_check CHECK (channel IN ('email', 'telefone', 'whatsapp', 'presencial', 'carta', 'formulario', 'outro')),
    CONSTRAINT privacy_subject_requests_due_check CHECK ((due_at = (opened_at + '15 days'::interval))),
    CONSTRAINT privacy_subject_requests_closed_check CHECK ((((status = ANY (ARRAY['concluido'::text, 'recusado'::text])) AND (response IS NOT NULL) AND (completed_at IS NOT NULL) AND (completed_by IS NOT NULL)) OR ((status = ANY (ARRAY['aberto'::text, 'em_andamento'::text])) AND (completed_at IS NULL) AND (completed_by IS NULL)))),
    CONSTRAINT privacy_subject_requests_text_check CHECK ((((pg_catalog.char_length(pg_catalog.btrim(requester_name)) >= 1) AND (pg_catalog.char_length(requester_name) <= 200)) AND ((details IS NULL) OR (pg_catalog.char_length(details) <= 5000)) AND ((response IS NULL) OR ((pg_catalog.char_length(pg_catalog.btrim(response)) >= 1) AND (pg_catalog.char_length(response) <= 10000))) AND ((legal_basis IS NULL) OR (pg_catalog.char_length(legal_basis) <= 300)))),
    CONSTRAINT privacy_subject_requests_idempotency_key_check CHECK (((idempotency_key IS NULL) OR ((pg_catalog.char_length(idempotency_key) >= 8) AND (pg_catalog.char_length(idempotency_key) <= 200)))),
    CONSTRAINT privacy_subject_requests_actor_check CHECK ((((pg_catalog.char_length(created_by) >= 1) AND (pg_catalog.char_length(created_by) <= 200)) AND ((pg_catalog.char_length(updated_by) >= 1) AND (pg_catalog.char_length(updated_by) <= 200)) AND ((completed_by IS NULL) OR (pg_catalog.char_length(completed_by) <= 200))))
);

CREATE INDEX idx_privacy_subject_requests_queue ON public.privacy_subject_requests USING btree (tenant_id, company_id, status, due_at) WHERE (deleted_at IS NULL);
CREATE INDEX idx_privacy_subject_requests_party ON public.privacy_subject_requests USING btree (tenant_id, company_id, party_id) WHERE ((party_id IS NOT NULL) AND (deleted_at IS NULL));

-- 2. O mínimo guardado por lei depois da anonimização.
CREATE TABLE public.privacy_retention_records (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    request_id uuid NOT NULL,
    party_id uuid NOT NULL,
    source text NOT NULL,
    source_id text NOT NULL,
    retained_name text NOT NULL,
    retained_document_kind text,
    retained_document_value text,
    retention_until date NOT NULL,
    legal_basis text NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text NOT NULL,
    deleted_at timestamp with time zone,
    CONSTRAINT privacy_retention_records_pkey PRIMARY KEY (id),
    CONSTRAINT privacy_retention_records_source_key UNIQUE (tenant_id, company_id, source, source_id),
    CONSTRAINT privacy_retention_records_request_fkey FOREIGN KEY (tenant_id, company_id, request_id) REFERENCES public.privacy_subject_requests(tenant_id, company_id, id),
    CONSTRAINT privacy_retention_records_party_fkey FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES public.parties(tenant_id, company_id, id),
    CONSTRAINT privacy_retention_records_scope_check CHECK (((pg_catalog.char_length(tenant_id) >= 1) AND (pg_catalog.char_length(tenant_id) <= 200) AND (pg_catalog.char_length(company_id) >= 1) AND (pg_catalog.char_length(company_id) <= 200))),
    CONSTRAINT privacy_retention_records_source_check CHECK (source IN ('sales_document', 'receivable')),
    CONSTRAINT privacy_retention_records_source_id_check CHECK (((pg_catalog.char_length(source_id) >= 1) AND (pg_catalog.char_length(source_id) <= 200))),
    CONSTRAINT privacy_retention_records_name_check CHECK (((pg_catalog.char_length(pg_catalog.btrim(retained_name)) >= 1) AND (pg_catalog.char_length(retained_name) <= 300))),
    CONSTRAINT privacy_retention_records_document_pair_check CHECK (((retained_document_kind IS NULL) = (retained_document_value IS NULL))),
    CONSTRAINT privacy_retention_records_document_format_check CHECK (((retained_document_kind IS NULL) OR ((retained_document_kind = 'cpf'::text) AND (retained_document_value ~ '^[0-9]{11}$'::text)) OR ((retained_document_kind = 'cnpj'::text) AND (retained_document_value ~ '^[0-9A-Z]{12}[0-9]{2}$'::text)))),
    CONSTRAINT privacy_retention_records_legal_basis_check CHECK (((pg_catalog.char_length(legal_basis) >= 1) AND (pg_catalog.char_length(legal_basis) <= 300))),
    CONSTRAINT privacy_retention_records_actor_check CHECK ((((pg_catalog.char_length(created_by) >= 1) AND (pg_catalog.char_length(created_by) <= 200)) AND ((pg_catalog.char_length(updated_by) >= 1) AND (pg_catalog.char_length(updated_by) <= 200))))
);

CREATE INDEX idx_privacy_retention_records_party ON public.privacy_retention_records USING btree (tenant_id, company_id, party_id);
CREATE INDEX idx_privacy_retention_records_request ON public.privacy_retention_records USING btree (tenant_id, company_id, request_id);

-- 3. Guarda do pedido.
CREATE FUNCTION dz23_private.privacy_subject_request_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.protocol IS DISTINCT FROM OLD.protocol
     OR NEW.type IS DISTINCT FROM OLD.type
     OR NEW.channel IS DISTINCT FROM OLD.channel
     OR NEW.requester_name IS DISTINCT FROM OLD.requester_name
     OR NEW.opened_at IS DISTINCT FROM OLD.opened_at
     OR NEW.due_at IS DISTINCT FROM OLD.due_at
     OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'PRIVACY_REQUEST_KEY_IMMUTABLE' USING ERRCODE = '42501',
      DETAIL = 'Protocolo, tipo, canal, quem pediu, abertura, prazo e dados de criação de um pedido não mudam.';
  END IF;
  IF OLD.status IN ('concluido', 'recusado')
     AND (pg_catalog.to_jsonb(NEW) - ARRAY['updated_at', 'updated_by']) IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - ARRAY['updated_at', 'updated_by']) THEN
    RAISE EXCEPTION 'PRIVACY_REQUEST_CLOSED' USING ERRCODE = '42501',
      DETAIL = 'Pedido concluído ou recusado é final.';
  END IF;
  IF OLD.party_id IS NOT NULL AND NEW.party_id IS DISTINCT FROM OLD.party_id THEN
    RAISE EXCEPTION 'PRIVACY_REQUEST_PARTY_IMMUTABLE' USING ERRCODE = '42501',
      DETAIL = 'O pedido já aponta para uma pessoa; não muda de pessoa.';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status
     AND NOT ((OLD.status = 'aberto' AND NEW.status IN ('em_andamento', 'concluido', 'recusado'))
              OR (OLD.status = 'em_andamento' AND NEW.status IN ('concluido', 'recusado'))) THEN
    RAISE EXCEPTION 'PRIVACY_REQUEST_TRANSITION_INVALID' USING ERRCODE = '23514',
      DETAIL = pg_catalog.format('%s → %s não é permitido.', OLD.status, NEW.status);
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
REVOKE ALL ON FUNCTION dz23_private.privacy_subject_request_guard() FROM PUBLIC;

CREATE TRIGGER trg_privacy_subject_requests_guard BEFORE UPDATE ON public.privacy_subject_requests FOR EACH ROW EXECUTE FUNCTION dz23_private.privacy_subject_request_guard();

-- 4. Limpeza do rastro da pessoa já anonimizada (consultas de crédito e linhas brutas de importação).
CREATE FUNCTION dz23_private.privacy_purge_party_traces(p_tenant_id text, p_company_id text, p_party_id uuid, p_document_value text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $purge$
DECLARE
  removed_checks integer := 0;
  cleared_rows integer := 0;
BEGIN
  IF p_tenant_id IS NULL OR p_company_id IS NULL OR p_party_id IS NULL
     OR p_tenant_id IS DISTINCT FROM pg_catalog.current_setting('dz23.tenant_id', true)
     OR p_company_id IS DISTINCT FROM pg_catalog.current_setting('dz23.company_id', true) THEN
    RAISE EXCEPTION 'PRIVACY_PURGE_SCOPE_MISMATCH' USING ERRCODE = '42501',
      DETAIL = 'A limpeza só vale para a empresa da transação.';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.parties p
     WHERE p.tenant_id = p_tenant_id AND p.company_id = p_company_id AND p.id = p_party_id
       AND p.anonymized_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'PRIVACY_PARTY_NOT_ANONYMIZED' USING ERRCODE = '42501',
      DETAIL = 'Só a pessoa já anonimizada desta empresa tem o rastro limpo.';
  END IF;

  DELETE FROM public.credit_checks c
   WHERE c.tenant_id = p_tenant_id AND c.company_id = p_company_id AND c.party_id = p_party_id;
  GET DIAGNOSTICS removed_checks = ROW_COUNT;

  UPDATE public.data_import_rows r
     SET raw = '[]'::jsonb, normalized = NULL, errors = '[]'::jsonb, updated_at = pg_catalog.now()
    FROM public.data_import_batches b
   WHERE r.tenant_id = p_tenant_id AND r.company_id = p_company_id
     AND b.tenant_id = p_tenant_id AND b.company_id = p_company_id AND b.id = r.batch_id
     AND (r.raw <> '[]'::jsonb OR r.normalized IS NOT NULL OR r.errors <> '[]'::jsonb)
     AND (
       r.record_id = p_party_id
       OR (p_document_value IS NOT NULL AND b.target NOT IN ('produtos', 'servicos') AND (
         (r.normalized -> 'document' ->> 'value') = p_document_value
         OR EXISTS (
           SELECT 1 FROM pg_catalog.jsonb_array_elements_text(CASE WHEN pg_catalog.jsonb_typeof(r.raw) = 'array' THEN r.raw ELSE '[]'::jsonb END) AS cell(value)
            WHERE (CASE WHEN pg_catalog.char_length(pg_catalog.regexp_replace(pg_catalog.upper(cell.value), '[^0-9A-Z]', '', 'g')) BETWEEN 1 AND pg_catalog.char_length(p_document_value)
                        THEN pg_catalog.lpad(pg_catalog.regexp_replace(pg_catalog.upper(cell.value), '[^0-9A-Z]', '', 'g'), pg_catalog.char_length(p_document_value), '0')
                   END) = p_document_value
         )
       ))
     );
  GET DIAGNOSTICS cleared_rows = ROW_COUNT;

  RETURN pg_catalog.jsonb_build_object('creditChecks', removed_checks, 'importRows', cleared_rows);
END;
$purge$;
REVOKE ALL ON FUNCTION dz23_private.privacy_purge_party_traces(text, text, uuid, text) FROM PUBLIC;

-- 5. RLS por empresa.
ALTER TABLE public.privacy_subject_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.privacy_subject_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY privacy_subject_requests_app_select ON public.privacy_subject_requests FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY privacy_subject_requests_app_insert ON public.privacy_subject_requests FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY privacy_subject_requests_app_update ON public.privacy_subject_requests FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY privacy_subject_requests_migrator ON public.privacy_subject_requests TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.privacy_retention_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.privacy_retention_records FORCE ROW LEVEL SECURITY;
CREATE POLICY privacy_retention_records_app_select ON public.privacy_retention_records FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY privacy_retention_records_app_insert ON public.privacy_retention_records FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY privacy_retention_records_migrator ON public.privacy_retention_records TO dz23_migrator
  USING (true) WITH CHECK (true);

-- 6. Privilégio mínimo: desfaz o ALTER DEFAULT PRIVILEGES do ambiente (que daria DELETE ao app) antes
-- do GRANT.
REVOKE ALL ON TABLE public.privacy_subject_requests FROM PUBLIC;
REVOKE ALL ON TABLE public.privacy_subject_requests FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.privacy_retention_records FROM PUBLIC;
REVOKE ALL ON TABLE public.privacy_retention_records FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.privacy_subject_requests TO dz23_app;
GRANT UPDATE (status, party_id, response, legal_basis, completed_at, completed_by, updated_at, updated_by) ON TABLE public.privacy_subject_requests TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.privacy_retention_records TO dz23_app;
GRANT EXECUTE ON FUNCTION dz23_private.privacy_purge_party_traces(text, text, uuid, text) TO dz23_app;

-- Conferência final: RLS forçado, políticas exatas, privilégio efetivo, gatilho ligado e funções sem
-- PUBLIC (a de limpeza só para o app). Se algo sobrar ou faltar, a migração falha e desfaz tudo.
DO $f2_lgpd_check$
DECLARE
  lgpd_table text;
  expected_policies text[];
  runtime_role text;
  lgpd_function regprocedure;
BEGIN
  FOREACH lgpd_table IN ARRAY ARRAY['privacy_subject_requests', 'privacy_retention_records'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class c
      WHERE c.oid = ('public.' || lgpd_table)::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity
    ) THEN
      RAISE EXCEPTION 'DZ23_F2_LGPD_RLS_MISSING:%', lgpd_table;
    END IF;
    expected_policies := ARRAY[lgpd_table || '_app_select', lgpd_table || '_app_insert', lgpd_table || '_migrator']
      || CASE WHEN lgpd_table = 'privacy_subject_requests' THEN ARRAY[lgpd_table || '_app_update'] ELSE ARRAY[]::text[] END;
    IF (
      SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy p
      WHERE p.polrelid = ('public.' || lgpd_table)::pg_catalog.regclass AND p.polname = ANY (expected_policies)
    ) <> pg_catalog.cardinality(expected_policies) OR EXISTS (
      SELECT 1 FROM pg_catalog.pg_policy p
      WHERE p.polrelid = ('public.' || lgpd_table)::pg_catalog.regclass AND NOT (p.polname = ANY (expected_policies))
    ) THEN
      RAISE EXCEPTION 'DZ23_F2_LGPD_POLICY_MISSING:%', lgpd_table;
    END IF;
    FOREACH runtime_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(runtime_role, 'public.' || lgpd_table, 'DELETE,TRUNCATE,REFERENCES,TRIGGER')
         OR (lgpd_table = 'privacy_retention_records' AND pg_catalog.has_any_column_privilege(runtime_role, 'public.' || lgpd_table, 'UPDATE'))
         OR (runtime_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(runtime_role, 'public.' || lgpd_table, 'SELECT,INSERT,UPDATE')) THEN
        RAISE EXCEPTION 'DZ23_F2_LGPD_PRIVILEGE:%:%', runtime_role, lgpd_table;
      END IF;
    END LOOP;
    IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || lgpd_table, 'SELECT')
       OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || lgpd_table, 'INSERT') THEN
      RAISE EXCEPTION 'DZ23_F2_LGPD_APP_ACCESS_MISSING:%', lgpd_table;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_column_privilege('dz23_app', 'public.privacy_subject_requests', 'status', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.privacy_subject_requests', 'protocol', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.privacy_subject_requests', 'due_at', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F2_LGPD_PRIVILEGE:dz23_app:privacy_subject_requests_columns';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t
     WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
       AND t.tgrelid = 'public.privacy_subject_requests'::pg_catalog.regclass AND t.tgname = 'trg_privacy_subject_requests_guard'
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_LGPD_TRIGGER_MISSING';
  END IF;

  FOREACH lgpd_function IN ARRAY ARRAY[
    'dz23_private.privacy_subject_request_guard()',
    'dz23_private.privacy_purge_party_traces(text, text, uuid, text)'
  ]::pg_catalog.regprocedure[] LOOP
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc p
       WHERE p.oid = lgpd_function
         AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) acl WHERE acl.grantee = 0))
    ) THEN
      RAISE EXCEPTION 'DZ23_F2_LGPD_FUNCTION_PUBLIC:%', lgpd_function;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_function_privilege('dz23_app', 'dz23_private.privacy_purge_party_traces(text, text, uuid, text)', 'EXECUTE')
     OR pg_catalog.has_function_privilege('dz23_scheduler', 'dz23_private.privacy_purge_party_traces(text, text, uuid, text)', 'EXECUTE')
     OR pg_catalog.has_function_privilege('dz23_omnichannel_worker', 'dz23_private.privacy_purge_party_traces(text, text, uuid, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F2_LGPD_FUNCTION_PUBLIC:privacy_purge_party_traces';
  END IF;
END
$f2_lgpd_check$;

SET LOCAL search_path TO DEFAULT;
