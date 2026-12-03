-- F3-E1: cobranças (boleto híbrido com Pix, Pix e link de cartão) de uma parcela a receber. Migração
-- para a frente; roda na transação do motor, como dz23_migrator. Só cria (1 tabela, 2 funções, 1
-- gatilho e índices); não altera tabela existente nem apaga dado.
--
--   - fin_charges: uma tentativa de cobrança no provedor (pix_bcb, stripe ou parceiro_<id>) para uma
--     parcela (fin_installments). Guarda o RETRATO do pedido (valor, vencimento, validade, condições,
--     descrição e pagador) para que uma nova tentativa no provedor repita o MESMO corpo com a mesma
--     chave (o id da cobrança): o Asaas não tem chave de idempotência e o Stripe recusa corpo diferente.
--     O id do provedor (provider_charge_id) é gravado assim que o provedor responde, antes de qualquer
--     outra tentativa, e nunca muda depois. O token da página pública fica só como SHA-256.
--   - Uma cobrança 'criando' ou 'ativa' por parcela (índice único parcial): duas cobranças vivas da
--     mesma parcela não existem, nem sob concorrência.
--   - dz23_private.fin_charge_public_scope(hash): a página pública não tem sessão; esta função
--     (SECURITY DEFINER, dono dz23_migrator) devolve SÓ a empresa (tenant_id, company_id) da cobrança
--     com aquele hash. O resto é lido depois pelo app no escopo da empresa, pelo RLS normal.
--
-- Proteções:
--   1. RLS ligado e forçado; políticas fin_charges_app_select|insert|update pela empresa da transação
--      (dz23.tenant_id/dz23.company_id) e fin_charges_migrator. Sem DELETE para ninguém do app.
--   2. FK COMPOSTAS: a parcela (tenant_id, company_id, installment_id) e a cobrança substituída
--      (reemissão) são da MESMA empresa. UNIQUE (tenant_id, company_id, id) para as FKs das tarefas
--      seguintes (webhooks E5, Pix Automático E6, régua E7, LGPD H1).
--   3. Sem duplicar: UNIQUE (provider, provider_charge_id); UNIQUE (tenant_id, company_id, created_by,
--      idempotency_key) — repetir o pedido com a mesma chave acha a mesma cobrança.
--   4. Privilégio mínimo: dz23_app com SELECT e INSERT; UPDATE só nas colunas de andamento (situação,
--      dados devolvidos pelo provedor, pagamento, falha, cancelamento e autoria da mudança).
--   5. Gatilho de guarda (vale até para o dono): nasce 'criando' e sem dados do provedor; o retrato do
--      pedido não muda (dz23_migrator pode só anonimizar o pagador, LGPD H1); transições permitidas:
--      criando → ativa|falhou|paga|cancelada|expirada; ativa → paga|cancelada|expirada; falhou só grava
--      o id do provedor achado depois (uma vez) e tira a dúvida (outcome_uncertain true → false);
--      paga, cancelada e expirada são finais. O id do provedor e os dados de pagamento (linha, Pix,
--      link) são gravados uma vez; updated_at pelo banco.
-- Bloco final (falha fechada): RLS, políticas, privilégios, gatilho, funções (dono, search_path, ACL)
-- e dono (proowner) de TODA função SECURITY DEFINER dos esquemas da aplicação.
--
-- lock_timeout curto: CREATE TABLE/INDEX/TRIGGER pegam trava rápida; a FK para fin_installments pede
-- SHARE ROW EXCLUSIVE nela — com fila de bloqueio, falha rápido em vez de parar a API.
-- Reversão manual: scripts/down/20261203000600_f3_cobrancas.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3e1_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_COBRANCAS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.fin_installments') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_COBRANCAS_DEPENDENCY_MISSING:%', 'parcelas (fin_installments)'
      USING HINT = 'As migrações até a 20261203000300 precisam estar aplicadas.';
  END IF;
END
$f3e1_role$;

-- 1. Tabela ------------------------------------------------------------------------------------------

CREATE TABLE public.fin_charges (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    installment_id uuid NOT NULL,
    kind text NOT NULL,
    provider text NOT NULL,
    simulated boolean DEFAULT false NOT NULL,
    status text DEFAULT 'criando'::text NOT NULL,
    amount_cents bigint NOT NULL,
    due_date date,
    expires_at timestamp with time zone,
    description text NOT NULL,
    terms jsonb NOT NULL,
    max_installments integer,
    payer jsonb NOT NULL,
    public_token_hash text NOT NULL,
    replaces_charge_id uuid,
    provider_charge_id text,
    txid text,
    pix_copia_cola text,
    linha_digitavel text,
    barcode text,
    checkout_url text,
    paid_at timestamp with time zone,
    paid_cents bigint,
    failure_code text,
    failure_message text,
    outcome_uncertain boolean DEFAULT false NOT NULL,
    attempted_at timestamp with time zone,
    cancel_reason text,
    cancelled_at timestamp with time zone,
    cancelled_by text,
    idempotency_key text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT fin_charges_pkey PRIMARY KEY (id),
    CONSTRAINT fin_charges_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fin_charges_provider_charge_key UNIQUE (provider, provider_charge_id),
    CONSTRAINT fin_charges_idempotency_key UNIQUE (tenant_id, company_id, created_by, idempotency_key),
    CONSTRAINT fin_charges_public_token_hash_key UNIQUE (public_token_hash),
    CONSTRAINT fin_charges_installment_fkey FOREIGN KEY (tenant_id, company_id, installment_id) REFERENCES public.fin_installments(tenant_id, company_id, id),
    CONSTRAINT fin_charges_replaces_fkey FOREIGN KEY (tenant_id, company_id, replaces_charge_id) REFERENCES public.fin_charges(tenant_id, company_id, id),
    CONSTRAINT fin_charges_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_charges_kind_check CHECK (kind = ANY (ARRAY['boleto_pix'::text, 'pix'::text, 'pix_automatico'::text, 'cartao_link'::text])),
    CONSTRAINT fin_charges_provider_check CHECK (provider ~ '^(pix_bcb|stripe|parceiro_[a-z0-9_]{1,40})$'::text),
    CONSTRAINT fin_charges_status_check CHECK (status = ANY (ARRAY['criando'::text, 'ativa'::text, 'paga'::text, 'cancelada'::text, 'expirada'::text, 'falhou'::text])),
    CONSTRAINT fin_charges_amount_check CHECK (amount_cents BETWEEN 1 AND 9007199254740991),
    CONSTRAINT fin_charges_paid_cents_check CHECK ((paid_cents IS NULL) OR (paid_cents BETWEEN 1 AND 9007199254740991)),
    CONSTRAINT fin_charges_max_installments_check CHECK ((max_installments IS NULL) OR (kind = 'cartao_link'::text AND max_installments BETWEEN 1 AND 12)),
    CONSTRAINT fin_charges_description_check CHECK (pg_catalog.btrim(description) <> '' AND pg_catalog.char_length(description) <= 250),
    CONSTRAINT fin_charges_terms_check CHECK (pg_catalog.jsonb_typeof(terms) = 'object'::text),
    CONSTRAINT fin_charges_payer_check CHECK (pg_catalog.jsonb_typeof(payer) = 'object'::text),
    CONSTRAINT fin_charges_token_hash_check CHECK (public_token_hash ~ '^[0-9a-f]{64}$'::text),
    CONSTRAINT fin_charges_idempotency_check CHECK (pg_catalog.char_length(idempotency_key) BETWEEN 8 AND 200),
    CONSTRAINT fin_charges_provider_charge_check CHECK ((provider_charge_id IS NULL) OR (pg_catalog.btrim(provider_charge_id) <> '' AND pg_catalog.char_length(provider_charge_id) <= 255)),
    CONSTRAINT fin_charges_active_check CHECK ((status <> 'ativa'::text) OR (provider_charge_id IS NOT NULL)),
    CONSTRAINT fin_charges_paid_check CHECK ((status <> 'paga'::text) OR (paid_at IS NOT NULL AND paid_cents IS NOT NULL)),
    CONSTRAINT fin_charges_failed_check CHECK ((status <> 'falhou'::text) OR (failure_code IS NOT NULL AND failure_message IS NOT NULL)),
    CONSTRAINT fin_charges_uncertain_check CHECK ((NOT outcome_uncertain) OR (status = 'falhou'::text)),
    CONSTRAINT fin_charges_cancelled_check CHECK ((status <> 'cancelada'::text) OR (cancel_reason IS NOT NULL AND cancelled_at IS NOT NULL)),
    CONSTRAINT fin_charges_text_length_check CHECK (
      pg_catalog.char_length(COALESCE(txid, '')) <= 35
      AND pg_catalog.char_length(COALESCE(pix_copia_cola, '')) <= 1000
      AND pg_catalog.char_length(COALESCE(linha_digitavel, '')) <= 60
      AND pg_catalog.char_length(COALESCE(barcode, '')) <= 60
      AND pg_catalog.char_length(COALESCE(checkout_url, '')) <= 2048
      AND pg_catalog.char_length(COALESCE(failure_code, '')) <= 100
      AND pg_catalog.char_length(COALESCE(failure_message, '')) <= 500
      AND pg_catalog.char_length(COALESCE(cancel_reason, '')) <= 500
      AND pg_catalog.char_length(COALESCE(cancelled_by, '')) <= 200),
    CONSTRAINT fin_charges_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200)
);

-- Uma cobrança viva por parcela, mesmo com dois pedidos ao mesmo tempo.
CREATE UNIQUE INDEX fin_charges_one_live_per_installment ON public.fin_charges USING btree (tenant_id, company_id, installment_id)
  WHERE (status = ANY (ARRAY['criando'::text, 'ativa'::text]));
CREATE INDEX fin_charges_installment_idx ON public.fin_charges USING btree (tenant_id, company_id, installment_id, created_at DESC);
CREATE INDEX fin_charges_scope_created_idx ON public.fin_charges USING btree (tenant_id, company_id, created_at DESC);
CREATE INDEX fin_charges_scope_status_idx ON public.fin_charges USING btree (tenant_id, company_id, status, created_at DESC);

-- 2. Guarda da cobrança ------------------------------------------------------------------------------

-- SECURITY INVOKER: como dz23_app, só vê a empresa dele.
CREATE FUNCTION dz23_private.fin_charge_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status IS DISTINCT FROM 'criando' OR NEW.provider_charge_id IS NOT NULL OR NEW.paid_at IS NOT NULL OR NEW.paid_cents IS NOT NULL
       OR NEW.txid IS NOT NULL OR NEW.pix_copia_cola IS NOT NULL OR NEW.linha_digitavel IS NOT NULL OR NEW.barcode IS NOT NULL
       OR NEW.checkout_url IS NOT NULL OR NEW.cancelled_at IS NOT NULL OR NEW.outcome_uncertain THEN
      RAISE EXCEPTION 'CHARGE_STATUS_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_CHARGE_STATUS_INVALID',
        DETAIL = 'A cobrança nasce criando, sem dados do provedor.';
    END IF;
    NEW.updated_at := NEW.created_at;
    RETURN NEW;
  END IF;

  -- Retrato do pedido: não muda (o migrador pode só anonimizar o pagador, LGPD).
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.installment_id IS DISTINCT FROM OLD.installment_id
     OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.provider IS DISTINCT FROM OLD.provider
     OR NEW.simulated IS DISTINCT FROM OLD.simulated
     OR NEW.amount_cents IS DISTINCT FROM OLD.amount_cents
     OR NEW.due_date IS DISTINCT FROM OLD.due_date
     OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
     OR NEW.description IS DISTINCT FROM OLD.description
     OR NEW.terms IS DISTINCT FROM OLD.terms
     OR NEW.max_installments IS DISTINCT FROM OLD.max_installments
     OR NEW.public_token_hash IS DISTINCT FROM OLD.public_token_hash
     OR NEW.replaces_charge_id IS DISTINCT FROM OLD.replaces_charge_id
     OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR (NEW.payer IS DISTINCT FROM OLD.payer AND CURRENT_USER <> 'dz23_migrator') THEN
    RAISE EXCEPTION 'CHARGE_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_CHARGE_IMMUTABLE',
      DETAIL = 'O pedido da cobrança não muda: cancele e gere outra.';
  END IF;

  -- O id do provedor e os dados de pagamento são gravados uma vez.
  IF (OLD.provider_charge_id IS NOT NULL AND NEW.provider_charge_id IS DISTINCT FROM OLD.provider_charge_id)
     OR (OLD.txid IS NOT NULL AND NEW.txid IS DISTINCT FROM OLD.txid)
     OR (OLD.pix_copia_cola IS NOT NULL AND NEW.pix_copia_cola IS DISTINCT FROM OLD.pix_copia_cola)
     OR (OLD.linha_digitavel IS NOT NULL AND NEW.linha_digitavel IS DISTINCT FROM OLD.linha_digitavel)
     OR (OLD.barcode IS NOT NULL AND NEW.barcode IS DISTINCT FROM OLD.barcode)
     OR (OLD.checkout_url IS NOT NULL AND NEW.checkout_url IS DISTINCT FROM OLD.checkout_url)
     OR (OLD.paid_at IS NOT NULL AND NEW.paid_at IS DISTINCT FROM OLD.paid_at)
     OR (OLD.paid_cents IS NOT NULL AND NEW.paid_cents IS DISTINCT FROM OLD.paid_cents)
     OR (OLD.cancelled_at IS NOT NULL AND NEW.cancelled_at IS DISTINCT FROM OLD.cancelled_at) THEN
    RAISE EXCEPTION 'CHARGE_PROVIDER_DATA_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_CHARGE_PROVIDER_DATA_IMMUTABLE',
      DETAIL = 'O id do provedor e os dados de pagamento da cobrança são gravados uma vez.';
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF NOT (
         (OLD.status = 'criando' AND NEW.status = ANY (ARRAY['ativa', 'falhou', 'paga', 'cancelada', 'expirada']))
      OR (OLD.status = 'ativa' AND NEW.status = ANY (ARRAY['paga', 'cancelada', 'expirada']))
    ) THEN
      RAISE EXCEPTION 'CHARGE_STATUS_TRANSITION' USING ERRCODE = '23514', HINT = 'DZ23_CHARGE_STATUS_TRANSITION',
        DETAIL = pg_catalog.format('A cobrança não passa de %s para %s.', OLD.status, NEW.status);
    END IF;
  ELSIF OLD.status = ANY (ARRAY['paga', 'cancelada', 'expirada']) THEN
    IF NEW.provider_charge_id IS DISTINCT FROM OLD.provider_charge_id OR NEW.failure_code IS DISTINCT FROM OLD.failure_code
       OR NEW.failure_message IS DISTINCT FROM OLD.failure_message OR NEW.cancel_reason IS DISTINCT FROM OLD.cancel_reason
       OR NEW.outcome_uncertain IS DISTINCT FROM OLD.outcome_uncertain OR NEW.attempted_at IS DISTINCT FROM OLD.attempted_at
       OR NEW.txid IS DISTINCT FROM OLD.txid OR NEW.pix_copia_cola IS DISTINCT FROM OLD.pix_copia_cola
       OR NEW.linha_digitavel IS DISTINCT FROM OLD.linha_digitavel OR NEW.barcode IS DISTINCT FROM OLD.barcode
       OR NEW.checkout_url IS DISTINCT FROM OLD.checkout_url THEN
      RAISE EXCEPTION 'CHARGE_FINAL' USING ERRCODE = '23514', HINT = 'DZ23_CHARGE_FINAL',
        DETAIL = 'Cobrança paga, cancelada ou expirada não muda mais.';
    END IF;
  ELSIF OLD.status = 'falhou' THEN
    -- Falha com dúvida: depois de reconsultar, grava o id achado (uma vez) e tira a dúvida; nada mais.
    IF NEW.failure_code IS DISTINCT FROM OLD.failure_code
       OR NEW.cancel_reason IS DISTINCT FROM OLD.cancel_reason
       OR NEW.attempted_at IS DISTINCT FROM OLD.attempted_at
       OR (NEW.outcome_uncertain AND NOT OLD.outcome_uncertain)
       OR NEW.txid IS DISTINCT FROM OLD.txid OR NEW.pix_copia_cola IS DISTINCT FROM OLD.pix_copia_cola
       OR NEW.linha_digitavel IS DISTINCT FROM OLD.linha_digitavel OR NEW.barcode IS DISTINCT FROM OLD.barcode
       OR NEW.checkout_url IS DISTINCT FROM OLD.checkout_url
       OR NEW.paid_at IS DISTINCT FROM OLD.paid_at OR NEW.paid_cents IS DISTINCT FROM OLD.paid_cents THEN
      RAISE EXCEPTION 'CHARGE_FINAL' USING ERRCODE = '23514', HINT = 'DZ23_CHARGE_FINAL',
        DETAIL = 'Cobrança que falhou só registra o resultado da reconsulta ao provedor.';
    END IF;
  END IF;

  IF NEW.status <> 'paga' AND (NEW.paid_at IS NOT NULL OR NEW.paid_cents IS NOT NULL) THEN
    RAISE EXCEPTION 'CHARGE_STATUS_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_CHARGE_STATUS_INVALID',
      DETAIL = 'Dados de pagamento só em cobrança paga.';
  END IF;

  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.fin_charge_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_charge_guard() FROM PUBLIC;

CREATE TRIGGER trg_fin_charges_guard BEFORE INSERT OR UPDATE ON public.fin_charges FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_charge_guard();

-- 3. Resolução da empresa pelo hash do token (página pública, sem sessão) ------------------------------

CREATE FUNCTION dz23_private.fin_charge_public_scope(p_token_hash text) RETURNS TABLE(tenant_id text, company_id text)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $resolve$
BEGIN
  IF p_token_hash IS NULL OR NOT (p_token_hash ~ '^[0-9a-f]{64}$') THEN
    RETURN;
  END IF;
  RETURN QUERY
    SELECT c.tenant_id, c.company_id
      FROM public.fin_charges AS c
     WHERE c.public_token_hash = p_token_hash
     LIMIT 1;
END;
$resolve$;
ALTER FUNCTION dz23_private.fin_charge_public_scope(text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_charge_public_scope(text) FROM PUBLIC;

-- 4. RLS e privilégios -------------------------------------------------------------------------------

ALTER TABLE public.fin_charges ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fin_charges FORCE ROW LEVEL SECURITY;
CREATE POLICY fin_charges_app_select ON public.fin_charges FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_charges_app_insert ON public.fin_charges FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_charges_app_update ON public.fin_charges FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_charges_migrator ON public.fin_charges TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Privilégio mínimo: desfaz o ALTER DEFAULT PRIVILEGES do ambiente (que daria DELETE/TRUNCATE ao app)
-- antes do GRANT.
REVOKE ALL ON TABLE public.fin_charges FROM PUBLIC;
REVOKE ALL ON TABLE public.fin_charges FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.fin_charges TO dz23_app;
GRANT UPDATE (status, provider_charge_id, txid, pix_copia_cola, linha_digitavel, barcode, checkout_url, paid_at, paid_cents,
              failure_code, failure_message, outcome_uncertain, attempted_at, cancel_reason, cancelled_at, cancelled_by,
              updated_at, updated_by) ON TABLE public.fin_charges TO dz23_app;
GRANT EXECUTE ON FUNCTION dz23_private.fin_charge_public_scope(text) TO dz23_app;

-- 5. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ---------------------------------
DO $f3e1_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_app oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_app');
  v_policies text[] := ARRAY['fin_charges_app_select', 'fin_charges_app_insert', 'fin_charges_app_update', 'fin_charges_migrator'];
  v_role text;
  v_column text;
  v_name text;
  v_function regprocedure;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class AS c
     WHERE c.oid = 'public.fin_charges'::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
    RAISE EXCEPTION 'DZ23_F3_COBRANCAS_RLS_MISSING:fin_charges';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p
       WHERE p.polrelid = 'public.fin_charges'::pg_catalog.regclass AND p.polname = ANY (v_policies)) <> pg_catalog.cardinality(v_policies)
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS p
                 WHERE p.polrelid = 'public.fin_charges'::pg_catalog.regclass AND NOT (p.polname = ANY (v_policies))) THEN
    RAISE EXCEPTION 'DZ23_F3_COBRANCAS_POLICY_MISSING:fin_charges';
  END IF;

  FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_table_privilege(v_role, 'public.fin_charges', 'DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR (v_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(v_role, 'public.fin_charges', 'SELECT,INSERT,UPDATE')) THEN
      RAISE EXCEPTION 'DZ23_F3_COBRANCAS_PRIVILEGE:%:fin_charges', v_role;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.fin_charges', 'SELECT')
     OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.fin_charges', 'INSERT')
     OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.fin_charges', 'status', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F3_COBRANCAS_APP_ACCESS_MISSING:fin_charges';
  END IF;
  SELECT a.attname INTO v_column
    FROM pg_catalog.pg_attribute AS a
   WHERE a.attrelid = 'public.fin_charges'::pg_catalog.regclass AND a.attnum > 0 AND NOT a.attisdropped
     AND a.attname NOT IN ('status', 'provider_charge_id', 'txid', 'pix_copia_cola', 'linha_digitavel', 'barcode', 'checkout_url',
                           'paid_at', 'paid_cents', 'failure_code', 'failure_message', 'outcome_uncertain', 'attempted_at',
                           'cancel_reason', 'cancelled_at', 'cancelled_by', 'updated_at', 'updated_by')
     AND pg_catalog.has_column_privilege('dz23_app', 'public.fin_charges', a.attname, 'UPDATE')
   LIMIT 1;
  IF v_column IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F3_COBRANCAS_PRIVILEGE:dz23_app:fin_charges.%', v_column;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t
                  WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
                    AND t.tgrelid = 'public.fin_charges'::pg_catalog.regclass AND t.tgname = 'trg_fin_charges_guard') THEN
    RAISE EXCEPTION 'DZ23_F3_COBRANCAS_TRIGGER_MISSING';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_index AS i
                  WHERE i.indexrelid = 'public.fin_charges_one_live_per_installment'::pg_catalog.regclass AND i.indisunique AND i.indpred IS NOT NULL) THEN
    RAISE EXCEPTION 'DZ23_F3_COBRANCAS_LIVE_INDEX_MISSING';
  END IF;

  -- Guarda: dono dz23_migrator, search_path fixo, SECURITY INVOKER, nada para PUBLIC.
  IF NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc AS p
        WHERE p.oid = 'dz23_private.fin_charge_guard()'::pg_catalog.regprocedure AND p.proowner = v_migrator AND NOT p.prosecdef
          AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
    RAISE EXCEPTION 'DZ23_F3_COBRANCAS_FUNCTION_UNSAFE:dz23_private.fin_charge_guard()';
  END IF;
  -- Resolução pública: SECURITY DEFINER, dono dz23_migrator, search_path fixo, EXECUTE só para o app.
  IF NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc AS p
        WHERE p.oid = 'dz23_private.fin_charge_public_scope(text)'::pg_catalog.regprocedure AND p.proowner = v_migrator AND p.prosecdef
          AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
    RAISE EXCEPTION 'DZ23_F3_COBRANCAS_FUNCTION_UNSAFE:dz23_private.fin_charge_public_scope(text)';
  END IF;
  FOREACH v_function IN ARRAY ARRAY['dz23_private.fin_charge_guard()'::pg_catalog.regprocedure, 'dz23_private.fin_charge_public_scope(text)'::pg_catalog.regprocedure] LOOP
    IF EXISTS (
         SELECT 1 FROM pg_catalog.pg_proc AS p
          WHERE p.oid = v_function
            AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0))) THEN
      RAISE EXCEPTION 'DZ23_F3_COBRANCAS_FUNCTION_PUBLIC:%', v_function;
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p, pg_catalog.aclexplode(p.proacl) AS acl
              WHERE p.oid = 'dz23_private.fin_charge_guard()'::pg_catalog.regprocedure AND acl.grantee = v_app) THEN
    RAISE EXCEPTION 'DZ23_F3_COBRANCAS_FUNCTION_APP:dz23_private.fin_charge_guard()';
  END IF;
  IF NOT pg_catalog.has_function_privilege('dz23_app', 'dz23_private.fin_charge_public_scope(text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F3_COBRANCAS_APP_ACCESS_MISSING:fin_charge_public_scope';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_function_privilege(v_role, 'dz23_private.fin_charge_public_scope(text)', 'EXECUTE') THEN
      RAISE EXCEPTION 'DZ23_F3_COBRANCAS_FUNCTION_ROLE:%', v_role;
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
    RAISE EXCEPTION 'DZ23_F3_COBRANCAS_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f3e1_check$;

SET LOCAL search_path TO DEFAULT;
