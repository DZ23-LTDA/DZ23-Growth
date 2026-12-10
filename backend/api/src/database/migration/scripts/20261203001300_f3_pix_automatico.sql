-- F3-E6: Pix Automático ligado aos contratos recorrentes. Migração para a frente; roda na transação do
-- motor, como dz23_migrator. Cria 2 tabelas, 3 funções e gatilhos; amplia 2 CHECKs; não apaga dado.
--
--   - 'pix_automatico' passa a valer como forma de pagamento do contrato (sales_contracts.payment_method)
--     e das parcelas da venda (sales_document_installments.method), igual a PAYMENT_METHODS
--     (backend/shared/src/sales.ts). fin_installments já aceitava (B2). Só AMPLIA a lista: NOT VALID +
--     VALIDATE (a validação não trava escrita).
--   - fin_pix_mandates: a autorização de Pix Automático (recorrência no PSP, `/v2/rec`) de um contrato.
--     Nasce 'criando' ANTES da chamada ao PSP; o id do PSP (provider_mandate_id) e o BR Code de
--     autorização são gravados uma vez, assim que ele responde (o createMandate não é idempotente no PSP:
--     um mandato com id nunca é pedido de novo). Um vivo ('criando', 'aguardando_autorizacao', 'ativa')
--     por contrato (índice único parcial). max_amount_cents é o TETO DO DZ23 (não vai ao PSP: a API Pix
--     não tem teto do recebedor); fixed_amount_cents fica nulo (valor fixo travaria o reajuste).
--   - fin_pix_mandate_notices: avisos da rotina de agendamento (fora da janela, acima do limite, recusado
--     pelo PSP), um por parcela e motivo; só inserção.
--   - dz23_private.find_mandate_owner(provider, id): o webhook (E5) não tem sessão; esta função
--     (SECURITY DEFINER, dono dz23_migrator) devolve SÓ a empresa (tenant_id, company_id) do mandato.
--
-- Proteções:
--   1. RLS ligado e forçado; políticas <tabela>_app_select|insert (|update nos mandatos) pela empresa da
--      transação (dz23.tenant_id/dz23.company_id) e <tabela>_migrator. Sem DELETE para o app.
--   2. FK COMPOSTAS: contrato, pessoa, mandato e parcela da MESMA empresa.
--   3. Sem duplicar: UNIQUE (provider, provider_mandate_id); UNIQUE (tenant_id, company_id, created_by,
--      idempotency_key); aviso UNIQUE (tenant_id, company_id, installment_id, code).
--   4. Privilégio mínimo: dz23_app com SELECT e INSERT; UPDATE só nas colunas de andamento do mandato;
--      avisos só SELECT e INSERT (gatilho recusa UPDATE/DELETE até para o dono).
--   5. Gatilho de guarda do mandato (vale até para o dono): nasce 'criando' sem dados do PSP; o pedido
--      (contrato, pessoa, provedor, periodicidade, datas, valores, chave) não muda; o id do PSP e o BR Code
--      são gravados uma vez; transições: criando → aguardando_autorizacao|falhou; aguardando_autorizacao →
--      ativa|recusada|cancelada|expirada; ativa → cancelada|expirada; recusada, cancelada, expirada e
--      falhou são finais. updated_at pelo banco.
-- Bloco final (falha fechada): RLS, políticas, privilégios, gatilhos, índice, CHECKs, funções (dono,
-- search_path, ACL) e dono (proowner) de TODA função SECURITY DEFINER dos esquemas da aplicação.
--
-- lock_timeout curto: DROP/ADD CONSTRAINT em sales_contracts e sales_document_installments e as FKs pedem
-- trava rápida — com fila de bloqueio, falha rápido em vez de parar a API.
-- Reversão manual: scripts/down/20261203001300_f3_pix_automatico.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3e6_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_PIX_AUTOMATICO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.fin_charges') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_PIX_AUTOMATICO_DEPENDENCY_MISSING:%', 'cobranças (fin_charges)'
      USING HINT = 'As migrações até a 20261203000650 precisam estar aplicadas.';
  END IF;
  IF pg_catalog.to_regclass('public.sales_contracts') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_PIX_AUTOMATICO_DEPENDENCY_MISSING:%', 'contratos (sales_contracts)';
  END IF;
  IF pg_catalog.to_regclass('public.sales_document_installments') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_PIX_AUTOMATICO_DEPENDENCY_MISSING:%', 'parcelas da venda (sales_document_installments)';
  END IF;
  IF pg_catalog.to_regclass('public.fin_installments') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_PIX_AUTOMATICO_DEPENDENCY_MISSING:%', 'parcelas do financeiro (fin_installments)';
  END IF;
END
$f3e6_role$;

-- 1. Forma de pagamento 'pix_automatico' em contratos e parcelas da venda --------------------------------

ALTER TABLE public.sales_contracts DROP CONSTRAINT sales_contracts_payment_method_check;
ALTER TABLE public.sales_contracts ADD CONSTRAINT sales_contracts_payment_method_check CHECK (payment_method IN ('boleto', 'pix', 'cartao_credito', 'cartao_debito', 'dinheiro', 'transferencia', 'a_combinar', 'outro', 'pix_automatico')) NOT VALID;
ALTER TABLE public.sales_contracts VALIDATE CONSTRAINT sales_contracts_payment_method_check;
ALTER TABLE public.sales_document_installments DROP CONSTRAINT sales_document_installments_method_check;
ALTER TABLE public.sales_document_installments ADD CONSTRAINT sales_document_installments_method_check CHECK (method IN ('boleto', 'pix', 'cartao_credito', 'cartao_debito', 'dinheiro', 'transferencia', 'a_combinar', 'outro', 'pix_automatico')) NOT VALID;
ALTER TABLE public.sales_document_installments VALIDATE CONSTRAINT sales_document_installments_method_check;

-- 2. Mandatos ----------------------------------------------------------------------------------------

CREATE TABLE public.fin_pix_mandates (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    contract_id uuid NOT NULL,
    party_id uuid NOT NULL,
    provider text NOT NULL,
    simulated boolean DEFAULT false NOT NULL,
    provider_mandate_id text,
    status text DEFAULT 'criando'::text NOT NULL,
    frequency text NOT NULL,
    start_date date NOT NULL,
    end_date date,
    fixed_amount_cents bigint,
    max_amount_cents bigint,
    authorization_payload text,
    authorized_at timestamp with time zone,
    cancelled_at timestamp with time zone,
    cancel_reason text,
    cancelled_by text,
    failure_code text,
    failure_message text,
    outcome_uncertain boolean DEFAULT false NOT NULL,
    attempted_at timestamp with time zone,
    idempotency_key text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT fin_pix_mandates_pkey PRIMARY KEY (id),
    CONSTRAINT fin_pix_mandates_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fin_pix_mandates_provider_mandate_key UNIQUE (provider, provider_mandate_id),
    CONSTRAINT fin_pix_mandates_idempotency_key UNIQUE (tenant_id, company_id, created_by, idempotency_key),
    CONSTRAINT fin_pix_mandates_contract_fkey FOREIGN KEY (tenant_id, company_id, contract_id) REFERENCES public.sales_contracts(tenant_id, company_id, id),
    CONSTRAINT fin_pix_mandates_party_fkey FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES public.parties(tenant_id, company_id, id),
    CONSTRAINT fin_pix_mandates_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_pix_mandates_provider_check CHECK (provider = 'pix_bcb'::text),
    CONSTRAINT fin_pix_mandates_status_check CHECK (status = ANY (ARRAY['criando'::text, 'aguardando_autorizacao'::text, 'ativa'::text, 'recusada'::text, 'cancelada'::text, 'expirada'::text, 'falhou'::text])),
    CONSTRAINT fin_pix_mandates_frequency_check CHECK (frequency = ANY (ARRAY['semanal'::text, 'mensal'::text, 'trimestral'::text, 'semestral'::text, 'anual'::text])),
    CONSTRAINT fin_pix_mandates_dates_check CHECK ((end_date IS NULL) OR (end_date >= start_date)),
    CONSTRAINT fin_pix_mandates_fixed_amount_check CHECK ((fixed_amount_cents IS NULL) OR (fixed_amount_cents BETWEEN 1 AND 9007199254740991)),
    CONSTRAINT fin_pix_mandates_max_amount_check CHECK ((max_amount_cents IS NULL) OR (max_amount_cents BETWEEN 1 AND 9007199254740991)),
    CONSTRAINT fin_pix_mandates_provider_mandate_check CHECK ((provider_mandate_id IS NULL) OR (provider_mandate_id ~ '^[a-zA-Z0-9]{2,35}$'::text)),
    CONSTRAINT fin_pix_mandates_waiting_check CHECK ((status <> ALL (ARRAY['aguardando_autorizacao'::text, 'ativa'::text])) OR (provider_mandate_id IS NOT NULL AND authorization_payload IS NOT NULL)),
    CONSTRAINT fin_pix_mandates_active_check CHECK ((status <> 'ativa'::text) OR (authorized_at IS NOT NULL)),
    CONSTRAINT fin_pix_mandates_cancelled_check CHECK ((status <> 'cancelada'::text) OR (cancel_reason IS NOT NULL AND cancelled_at IS NOT NULL)),
    CONSTRAINT fin_pix_mandates_failed_check CHECK ((status <> 'falhou'::text) OR (failure_code IS NOT NULL AND failure_message IS NOT NULL)),
    CONSTRAINT fin_pix_mandates_uncertain_check CHECK ((NOT outcome_uncertain) OR (status = 'falhou'::text)),
    CONSTRAINT fin_pix_mandates_idempotency_check CHECK (pg_catalog.char_length(idempotency_key) BETWEEN 8 AND 200),
    CONSTRAINT fin_pix_mandates_text_length_check CHECK (
      pg_catalog.char_length(COALESCE(authorization_payload, '')) <= 1000
      AND pg_catalog.char_length(COALESCE(failure_code, '')) <= 100
      AND pg_catalog.char_length(COALESCE(failure_message, '')) <= 500
      AND pg_catalog.char_length(COALESCE(cancel_reason, '')) <= 500
      AND pg_catalog.char_length(COALESCE(cancelled_by, '')) <= 200
      AND pg_catalog.char_length(COALESCE(updated_by, '')) <= 200),
    CONSTRAINT fin_pix_mandates_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200)
);

-- Um mandato vivo por contrato, mesmo com dois pedidos ao mesmo tempo.
CREATE UNIQUE INDEX fin_pix_mandates_one_live_per_contract ON public.fin_pix_mandates USING btree (tenant_id, company_id, contract_id)
  WHERE (status = ANY (ARRAY['criando'::text, 'aguardando_autorizacao'::text, 'ativa'::text]));
CREATE INDEX fin_pix_mandates_contract_idx ON public.fin_pix_mandates USING btree (tenant_id, company_id, contract_id, created_at DESC);
CREATE INDEX fin_pix_mandates_status_idx ON public.fin_pix_mandates USING btree (tenant_id, company_id, status, created_at);

-- 3. Avisos da rotina -------------------------------------------------------------------------------

CREATE TABLE public.fin_pix_mandate_notices (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    mandate_id uuid NOT NULL,
    installment_id uuid NOT NULL,
    code text NOT NULL,
    message text NOT NULL,
    due_date date NOT NULL,
    amount_cents bigint NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT fin_pix_mandate_notices_pkey PRIMARY KEY (id),
    CONSTRAINT fin_pix_mandate_notices_installment_code_key UNIQUE (tenant_id, company_id, installment_id, code),
    CONSTRAINT fin_pix_mandate_notices_mandate_fkey FOREIGN KEY (tenant_id, company_id, mandate_id) REFERENCES public.fin_pix_mandates(tenant_id, company_id, id),
    CONSTRAINT fin_pix_mandate_notices_installment_fkey FOREIGN KEY (tenant_id, company_id, installment_id) REFERENCES public.fin_installments(tenant_id, company_id, id),
    CONSTRAINT fin_pix_mandate_notices_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_pix_mandate_notices_code_check CHECK (code = ANY (ARRAY['fora_da_janela'::text, 'acima_do_limite'::text, 'recusado_pelo_psp'::text])),
    CONSTRAINT fin_pix_mandate_notices_message_check CHECK (pg_catalog.btrim(message) <> '' AND pg_catalog.char_length(message) <= 500),
    CONSTRAINT fin_pix_mandate_notices_amount_check CHECK (amount_cents BETWEEN 0 AND 9007199254740991),
    CONSTRAINT fin_pix_mandate_notices_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200)
);

CREATE INDEX fin_pix_mandate_notices_mandate_idx ON public.fin_pix_mandate_notices USING btree (tenant_id, company_id, mandate_id, created_at DESC);

-- 4. Guardas ---------------------------------------------------------------------------------------

-- SECURITY INVOKER: como dz23_app, só vê a empresa dele.
CREATE FUNCTION dz23_private.fin_pix_mandate_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status IS DISTINCT FROM 'criando' OR NEW.provider_mandate_id IS NOT NULL OR NEW.authorization_payload IS NOT NULL
       OR NEW.authorized_at IS NOT NULL OR NEW.cancelled_at IS NOT NULL OR NEW.outcome_uncertain THEN
      RAISE EXCEPTION 'PIX_MANDATE_STATUS_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_PIX_MANDATE_STATUS_INVALID',
        DETAIL = 'O mandato nasce criando, sem dados do PSP.';
    END IF;
    NEW.updated_at := NEW.created_at;
    RETURN NEW;
  END IF;

  -- O pedido não muda: cancele e peça outro.
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.contract_id IS DISTINCT FROM OLD.contract_id
     OR NEW.party_id IS DISTINCT FROM OLD.party_id
     OR NEW.provider IS DISTINCT FROM OLD.provider
     OR NEW.simulated IS DISTINCT FROM OLD.simulated
     OR NEW.frequency IS DISTINCT FROM OLD.frequency
     OR NEW.start_date IS DISTINCT FROM OLD.start_date
     OR NEW.end_date IS DISTINCT FROM OLD.end_date
     OR NEW.fixed_amount_cents IS DISTINCT FROM OLD.fixed_amount_cents
     OR NEW.max_amount_cents IS DISTINCT FROM OLD.max_amount_cents
     OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'PIX_MANDATE_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_PIX_MANDATE_IMMUTABLE',
      DETAIL = 'O pedido do Pix Automático não muda: cancele e peça outro.';
  END IF;

  -- O id do PSP e o BR Code são gravados uma vez (o PSP não tem chave de idempotência na criação).
  IF (OLD.provider_mandate_id IS NOT NULL AND NEW.provider_mandate_id IS DISTINCT FROM OLD.provider_mandate_id)
     OR (OLD.authorization_payload IS NOT NULL AND NEW.authorization_payload IS DISTINCT FROM OLD.authorization_payload)
     OR (OLD.authorized_at IS NOT NULL AND NEW.authorized_at IS DISTINCT FROM OLD.authorized_at)
     OR (OLD.cancelled_at IS NOT NULL AND NEW.cancelled_at IS DISTINCT FROM OLD.cancelled_at) THEN
    RAISE EXCEPTION 'PIX_MANDATE_PROVIDER_DATA_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_PIX_MANDATE_IMMUTABLE',
      DETAIL = 'O id do PSP, o BR Code e as datas de autorização e cancelamento são gravados uma vez.';
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF NOT (
         (OLD.status = 'criando' AND NEW.status = ANY (ARRAY['aguardando_autorizacao', 'falhou']))
      OR (OLD.status = 'aguardando_autorizacao' AND NEW.status = ANY (ARRAY['ativa', 'recusada', 'cancelada', 'expirada']))
      OR (OLD.status = 'ativa' AND NEW.status = ANY (ARRAY['cancelada', 'expirada']))
    ) THEN
      RAISE EXCEPTION 'PIX_MANDATE_STATUS_TRANSITION' USING ERRCODE = '23514', HINT = 'DZ23_PIX_MANDATE_STATUS_TRANSITION',
        DETAIL = pg_catalog.format('O Pix Automático não passa de %s para %s.', OLD.status, NEW.status);
    END IF;
  ELSIF OLD.status = ANY (ARRAY['recusada', 'cancelada', 'expirada', 'falhou']) THEN
    RAISE EXCEPTION 'PIX_MANDATE_FINAL' USING ERRCODE = '23514', HINT = 'DZ23_PIX_MANDATE_STATUS_TRANSITION',
      DETAIL = 'Pix Automático recusado, cancelado, expirado ou que falhou não muda mais.';
  END IF;

  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.fin_pix_mandate_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_pix_mandate_guard() FROM PUBLIC;

CREATE TRIGGER trg_fin_pix_mandates_guard BEFORE INSERT OR UPDATE ON public.fin_pix_mandates FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_pix_mandate_guard();

-- Avisos: só inserção, para todos (até para o dono da tabela).
CREATE FUNCTION dz23_private.fin_pix_mandate_notices_append_only() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $append$
BEGIN
  RAISE EXCEPTION 'PIX_MANDATE_NOTICE_APPEND_ONLY' USING ERRCODE = '42501', HINT = 'DZ23_PIX_MANDATE_NOTICE_APPEND_ONLY',
    DETAIL = 'Aviso do Pix Automático não muda nem some.';
END;
$append$;
ALTER FUNCTION dz23_private.fin_pix_mandate_notices_append_only() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_pix_mandate_notices_append_only() FROM PUBLIC;

CREATE TRIGGER trg_fin_pix_mandate_notices_append_only BEFORE UPDATE OR DELETE ON public.fin_pix_mandate_notices FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_pix_mandate_notices_append_only();

-- 5. Dono do mandato pelo id do PSP (webhook, sem sessão) --------------------------------------------

CREATE FUNCTION dz23_private.find_mandate_owner(p_provider text, p_provider_mandate_id text) RETURNS TABLE(tenant_id text, company_id text)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $owner$
BEGIN
  IF p_provider IS NULL OR p_provider_mandate_id IS NULL OR NOT (p_provider_mandate_id ~ '^[a-zA-Z0-9]{2,35}$') THEN
    RETURN;
  END IF;
  RETURN QUERY
    SELECT m.tenant_id, m.company_id
      FROM public.fin_pix_mandates AS m
     WHERE m.provider = p_provider AND m.provider_mandate_id = p_provider_mandate_id
     LIMIT 1;
END;
$owner$;
ALTER FUNCTION dz23_private.find_mandate_owner(text, text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.find_mandate_owner(text, text) FROM PUBLIC;

-- 6. RLS e privilégios -------------------------------------------------------------------------------

ALTER TABLE public.fin_pix_mandates ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fin_pix_mandates FORCE ROW LEVEL SECURITY;
CREATE POLICY fin_pix_mandates_app_select ON public.fin_pix_mandates FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_pix_mandates_app_insert ON public.fin_pix_mandates FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_pix_mandates_app_update ON public.fin_pix_mandates FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_pix_mandates_migrator ON public.fin_pix_mandates TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.fin_pix_mandate_notices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fin_pix_mandate_notices FORCE ROW LEVEL SECURITY;
CREATE POLICY fin_pix_mandate_notices_app_select ON public.fin_pix_mandate_notices FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_pix_mandate_notices_app_insert ON public.fin_pix_mandate_notices FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_pix_mandate_notices_migrator ON public.fin_pix_mandate_notices TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Privilégio mínimo: desfaz o ALTER DEFAULT PRIVILEGES do ambiente (que daria DELETE/TRUNCATE ao app)
-- antes do GRANT.
REVOKE ALL ON TABLE public.fin_pix_mandates FROM PUBLIC;
REVOKE ALL ON TABLE public.fin_pix_mandates FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.fin_pix_mandates TO dz23_app;
GRANT UPDATE (status, provider_mandate_id, authorization_payload, authorized_at, cancelled_at, cancel_reason, cancelled_by,
              failure_code, failure_message, outcome_uncertain, attempted_at, updated_at, updated_by) ON TABLE public.fin_pix_mandates TO dz23_app;
REVOKE ALL ON TABLE public.fin_pix_mandate_notices FROM PUBLIC;
REVOKE ALL ON TABLE public.fin_pix_mandate_notices FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.fin_pix_mandate_notices TO dz23_app;
GRANT EXECUTE ON FUNCTION dz23_private.find_mandate_owner(text, text) TO dz23_app;

-- 7. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ---------------------------------
DO $f3e6_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_app oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_app');
  v_table text;
  v_policies text[];
  v_role text;
  v_column text;
  v_name text;
  v_function regprocedure;
  v_definition text;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['fin_pix_mandates', 'fin_pix_mandate_notices'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class AS c
       WHERE c.oid = pg_catalog.to_regclass('public.' || v_table) AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F3_PIX_AUTOMATICO_RLS_MISSING:%', v_table;
    END IF;
    v_policies := CASE WHEN v_table = 'fin_pix_mandates'
      THEN ARRAY['fin_pix_mandates_app_select', 'fin_pix_mandates_app_insert', 'fin_pix_mandates_app_update', 'fin_pix_mandates_migrator']
      ELSE ARRAY['fin_pix_mandate_notices_app_select', 'fin_pix_mandate_notices_app_insert', 'fin_pix_mandate_notices_migrator'] END;
    IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p
         WHERE p.polrelid = pg_catalog.to_regclass('public.' || v_table) AND p.polname = ANY (v_policies)) <> pg_catalog.cardinality(v_policies)
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS p
                   WHERE p.polrelid = pg_catalog.to_regclass('public.' || v_table) AND NOT (p.polname = ANY (v_policies))) THEN
      RAISE EXCEPTION 'DZ23_F3_PIX_AUTOMATICO_POLICY_MISSING:%', v_table;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(v_role, 'public.' || v_table, 'DELETE,TRUNCATE,REFERENCES,TRIGGER')
         OR (v_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(v_role, 'public.' || v_table, 'SELECT,INSERT,UPDATE')) THEN
        RAISE EXCEPTION 'DZ23_F3_PIX_AUTOMATICO_PRIVILEGE:%:%', v_role, v_table;
      END IF;
    END LOOP;
    IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || v_table, 'SELECT')
       OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || v_table, 'INSERT') THEN
      RAISE EXCEPTION 'DZ23_F3_PIX_AUTOMATICO_APP_ACCESS_MISSING:%', v_table;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_column_privilege('dz23_app', 'public.fin_pix_mandates', 'status', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F3_PIX_AUTOMATICO_APP_ACCESS_MISSING:fin_pix_mandates.status';
  END IF;
  SELECT a.attname INTO v_column
    FROM pg_catalog.pg_attribute AS a
   WHERE a.attrelid = 'public.fin_pix_mandates'::pg_catalog.regclass AND a.attnum > 0 AND NOT a.attisdropped
     AND a.attname NOT IN ('status', 'provider_mandate_id', 'authorization_payload', 'authorized_at', 'cancelled_at', 'cancel_reason', 'cancelled_by',
                           'failure_code', 'failure_message', 'outcome_uncertain', 'attempted_at', 'updated_at', 'updated_by')
     AND pg_catalog.has_column_privilege('dz23_app', 'public.fin_pix_mandates', a.attname, 'UPDATE')
   LIMIT 1;
  IF v_column IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F3_PIX_AUTOMATICO_PRIVILEGE:dz23_app:fin_pix_mandates.%', v_column;
  END IF;
  IF pg_catalog.has_any_column_privilege('dz23_app', 'public.fin_pix_mandate_notices', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F3_PIX_AUTOMATICO_PRIVILEGE:dz23_app:fin_pix_mandate_notices.update';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t
                  WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
                    AND t.tgrelid = 'public.fin_pix_mandates'::pg_catalog.regclass AND t.tgname = 'trg_fin_pix_mandates_guard')
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t
                  WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
                    AND t.tgrelid = 'public.fin_pix_mandate_notices'::pg_catalog.regclass AND t.tgname = 'trg_fin_pix_mandate_notices_append_only') THEN
    RAISE EXCEPTION 'DZ23_F3_PIX_AUTOMATICO_TRIGGER_MISSING';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_index AS i
                  WHERE i.indexrelid = 'public.fin_pix_mandates_one_live_per_contract'::pg_catalog.regclass AND i.indisunique AND i.indpred IS NOT NULL) THEN
    RAISE EXCEPTION 'DZ23_F3_PIX_AUTOMATICO_LIVE_INDEX_MISSING';
  END IF;

  -- A forma 'pix_automatico' nos dois CHECKs, validados.
  FOREACH v_name IN ARRAY ARRAY['sales_contracts.sales_contracts_payment_method_check', 'sales_document_installments.sales_document_installments_method_check'] LOOP
    SELECT pg_catalog.pg_get_constraintdef(con.oid) INTO v_definition
      FROM pg_catalog.pg_constraint AS con
     WHERE con.conrelid = pg_catalog.to_regclass('public.' || pg_catalog.split_part(v_name, '.', 1))
       AND con.conname = pg_catalog.split_part(v_name, '.', 2) AND con.convalidated;
    IF v_definition IS NULL OR pg_catalog.strpos(v_definition, '''pix_automatico''') = 0 THEN
      RAISE EXCEPTION 'DZ23_F3_PIX_AUTOMATICO_PAYMENT_METHOD_CHECK:%', v_name;
    END IF;
  END LOOP;

  -- Guardas: dono dz23_migrator, search_path fixo, SECURITY INVOKER, nada para PUBLIC nem para o app.
  FOREACH v_function IN ARRAY ARRAY['dz23_private.fin_pix_mandate_guard()'::pg_catalog.regprocedure,
                                    'dz23_private.fin_pix_mandate_notices_append_only()'::pg_catalog.regprocedure] LOOP
    IF NOT EXISTS (
         SELECT 1 FROM pg_catalog.pg_proc AS p
          WHERE p.oid = v_function AND p.proowner = v_migrator AND NOT p.prosecdef
            AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
      RAISE EXCEPTION 'DZ23_F3_PIX_AUTOMATICO_FUNCTION_UNSAFE:%', v_function;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p, pg_catalog.aclexplode(p.proacl) AS acl
                WHERE p.oid = v_function AND acl.grantee = v_app) THEN
      RAISE EXCEPTION 'DZ23_F3_PIX_AUTOMATICO_FUNCTION_ROLE:dz23_app:%', v_function;
    END IF;
  END LOOP;
  -- Dono do mandato: SECURITY DEFINER, dono dz23_migrator, search_path fixo, EXECUTE só para o app.
  IF NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc AS p
        WHERE p.oid = 'dz23_private.find_mandate_owner(text, text)'::pg_catalog.regprocedure AND p.proowner = v_migrator AND p.prosecdef
          AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
    RAISE EXCEPTION 'DZ23_F3_PIX_AUTOMATICO_FUNCTION_UNSAFE:dz23_private.find_mandate_owner(text, text)';
  END IF;
  FOREACH v_function IN ARRAY ARRAY['dz23_private.fin_pix_mandate_guard()'::pg_catalog.regprocedure,
                                    'dz23_private.fin_pix_mandate_notices_append_only()'::pg_catalog.regprocedure,
                                    'dz23_private.find_mandate_owner(text, text)'::pg_catalog.regprocedure] LOOP
    IF EXISTS (
         SELECT 1 FROM pg_catalog.pg_proc AS p
          WHERE p.oid = v_function
            AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0))) THEN
      RAISE EXCEPTION 'DZ23_F3_PIX_AUTOMATICO_FUNCTION_PUBLIC:%', v_function;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_function_privilege('dz23_app', 'dz23_private.find_mandate_owner(text, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F3_PIX_AUTOMATICO_APP_ACCESS_MISSING:find_mandate_owner';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_function_privilege(v_role, 'dz23_private.find_mandate_owner(text, text)', 'EXECUTE') THEN
      RAISE EXCEPTION 'DZ23_F3_PIX_AUTOMATICO_FUNCTION_ROLE:%', v_role;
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
    RAISE EXCEPTION 'DZ23_F3_PIX_AUTOMATICO_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f3e6_check$;

SET LOCAL search_path TO DEFAULT;
