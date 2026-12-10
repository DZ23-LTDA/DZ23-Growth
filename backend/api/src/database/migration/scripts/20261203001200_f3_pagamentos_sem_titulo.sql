-- F3-E5: webhooks de pagamento — pagamento sem título, token do webhook do Pix, dono da cobrança pelo id
-- do provedor e o PaymentIntent do Stripe na cobrança. Migração para a frente; roda na transação do
-- motor, como dz23_migrator. Cria 2 tabelas, 1 coluna, 3 guardas e 3 funções SECURITY DEFINER; não apaga
-- dado.
--
--   - fin_unapplied_payments: dinheiro que chegou e NÃO virou baixa — parcela já paga, cancelada ou
--     renegociada; valor acima do devido (o excedente); cobrança já encerrada (falhou, cancelada ou
--     expirada: o gatilho da 000600 recusa 'paga' nela); estorno feito no provedor (pendência para
--     estornar a baixa no Financeiro). O dinheiro nunca some: fica 'pendente' até uma pessoa resolver
--     ('aplicar_em_outra_parcela' com a baixa gerada, 'devolvido_ao_cliente' ou 'credito_do_cliente').
--     Um por (empresa, provedor, id do provedor, motivo): o mesmo aviso não cria dois.
--   - fin_pix_webhook_hooks: o Pix do BCB não assina o corpo do webhook; a rota pública leva um token
--     secreto de 32 bytes no CAMINHO. Aqui fica só o SHA-256 (um ativo por empresa; o novo nasce
--     pendente e só vira ativo — revogando o anterior — depois que o PSP aceitou a URL nova).
--   - fin_charges.provider_payment_ref: o PaymentIntent (pi_…) da sessão de Checkout paga. O estorno do
--     Stripe pode chegar só com ele (sem o chargeId no metadata): a cobrança é achada por aqui. Gravado
--     uma vez (guarda própria).
--   - dz23_private.find_charge_owner(provedor, id) / find_charge_owner_by_id(provedor, chargeId) /
--     find_pix_webhook_owner(sha256): o webhook não tem sessão; estas funções devolvem SÓ a empresa
--     (tenant_id, company_id). O resto é lido depois no escopo da empresa, pelo RLS normal.
--
-- Proteções:
--   1. RLS ligado e forçado nas 2 tabelas; políticas <tabela>_app_select|insert|update pela empresa da
--      transação (dz23.tenant_id/dz23.company_id) e <tabela>_migrator. Sem DELETE para ninguém do app.
--   2. FK COMPOSTAS: cobrança, parcela, parcela da resolução e baixa da resolução da MESMA empresa.
--   3. Privilégio mínimo: dz23_app com SELECT e INSERT; UPDATE só nas colunas da resolução (sem
--      pagamento) e da revogação/ativação (token). updated_at pelo banco.
--   4. Guardas (valem até para o dono): pagamento sem título só passa de 'pendente' para 'resolvido'
--      (uma vez) e nunca é apagado; token só ganha ativação e revogação (uma vez cada); o PaymentIntent
--      da cobrança é gravado uma vez.
--   5. Funções SECURITY DEFINER: dono dz23_migrator, search_path = pg_catalog, EXECUTE só dz23_app.
-- Bloco final (falha fechada): RLS, políticas, privilégios, gatilhos, funções (dono, SECURITY
-- DEFINER/INVOKER, search_path, ACL) e dono (proowner) de TODA função SECURITY DEFINER da aplicação.
--
-- lock_timeout curto: ADD COLUMN sem valor padrão, CREATE INDEX e as FKs pedem trava rápida; com fila,
-- falha rápido em vez de parar a API. Reversão manual: scripts/down/20261203001200_f3_pagamentos_sem_titulo.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3e5_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_PAGAMENTOS_SEM_TITULO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.fin_charges') IS NULL
     OR pg_catalog.to_regclass('public.fin_settlements') IS NULL
     OR pg_catalog.to_regclass('public.provider_webhook_events') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_PAGAMENTOS_SEM_TITULO_DEPENDENCY_MISSING:%', 'cobranças (000600), razão (000300) e eventos de aviso (000500)'
      USING HINT = 'As migrações até a 20261203000650 precisam estar aplicadas.';
  END IF;
END
$f3e5_role$;

-- 1. Tabelas -----------------------------------------------------------------------------------------

CREATE TABLE public.fin_unapplied_payments (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    charge_id uuid NOT NULL,
    installment_id uuid NOT NULL,
    provider text NOT NULL,
    provider_charge_id text NOT NULL,
    amount_cents bigint NOT NULL,
    paid_at timestamp with time zone NOT NULL,
    paid_on date NOT NULL,
    reason text NOT NULL,
    status text DEFAULT 'pendente'::text NOT NULL,
    resolution text,
    resolution_installment_id uuid,
    resolution_settlement_id uuid,
    resolution_note text,
    resolved_by text,
    resolved_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT fin_unapplied_payments_pkey PRIMARY KEY (id),
    CONSTRAINT fin_unapplied_payments_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fin_unapplied_payments_payment_key UNIQUE (tenant_id, company_id, provider, provider_charge_id, reason),
    CONSTRAINT fin_unapplied_payments_charge_fkey FOREIGN KEY (tenant_id, company_id, charge_id) REFERENCES public.fin_charges(tenant_id, company_id, id),
    CONSTRAINT fin_unapplied_payments_installment_fkey FOREIGN KEY (tenant_id, company_id, installment_id) REFERENCES public.fin_installments(tenant_id, company_id, id),
    CONSTRAINT fin_unapplied_payments_resolution_installment_fkey FOREIGN KEY (tenant_id, company_id, resolution_installment_id) REFERENCES public.fin_installments(tenant_id, company_id, id),
    CONSTRAINT fin_unapplied_payments_resolution_settlement_fkey FOREIGN KEY (tenant_id, company_id, resolution_settlement_id) REFERENCES public.fin_settlements(tenant_id, company_id, id),
    CONSTRAINT fin_unapplied_payments_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_unapplied_payments_provider_check CHECK (provider ~ '^(pix_bcb|stripe|parceiro_[a-z0-9_]{1,40})$'::text),
    CONSTRAINT fin_unapplied_payments_provider_charge_check CHECK (pg_catalog.btrim(provider_charge_id) <> '' AND pg_catalog.char_length(provider_charge_id) <= 255),
    CONSTRAINT fin_unapplied_payments_amount_check CHECK (amount_cents BETWEEN 1 AND 9007199254740991),
    CONSTRAINT fin_unapplied_payments_reason_check CHECK (reason = ANY (ARRAY['titulo_pago'::text, 'titulo_cancelado'::text, 'titulo_renegociado'::text, 'valor_maior'::text, 'cobranca_encerrada'::text, 'estorno_no_provedor'::text])),
    CONSTRAINT fin_unapplied_payments_status_check CHECK (status = ANY (ARRAY['pendente'::text, 'resolvido'::text])),
    CONSTRAINT fin_unapplied_payments_resolution_check CHECK ((resolution IS NULL) OR (resolution = ANY (ARRAY['aplicar_em_outra_parcela'::text, 'devolvido_ao_cliente'::text, 'credito_do_cliente'::text]))),
    CONSTRAINT fin_unapplied_payments_resolved_check CHECK ((status = 'pendente'::text) = (resolution IS NULL AND resolved_at IS NULL AND resolved_by IS NULL)),
    CONSTRAINT fin_unapplied_payments_apply_check CHECK (((resolution = 'aplicar_em_outra_parcela'::text) = (resolution_installment_id IS NOT NULL AND resolution_settlement_id IS NOT NULL))
      AND ((resolution_installment_id IS NULL) = (resolution_settlement_id IS NULL))),
    CONSTRAINT fin_unapplied_payments_refund_check CHECK ((reason <> 'estorno_no_provedor'::text) OR (resolution IS NULL) OR (resolution <> 'aplicar_em_outra_parcela'::text)),
    CONSTRAINT fin_unapplied_payments_text_check CHECK (pg_catalog.char_length(COALESCE(resolution_note, '')) <= 500 AND pg_catalog.char_length(COALESCE(resolved_by, '')) <= 200
      AND pg_catalog.char_length(COALESCE(updated_by, '')) <= 200),
    CONSTRAINT fin_unapplied_payments_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200)
);

CREATE TABLE public.fin_pix_webhook_hooks (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    token_sha256 text NOT NULL,
    activated_at timestamp with time zone,
    revoked_at timestamp with time zone,
    revoked_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT fin_pix_webhook_hooks_pkey PRIMARY KEY (id),
    CONSTRAINT fin_pix_webhook_hooks_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fin_pix_webhook_hooks_token_key UNIQUE (token_sha256),
    CONSTRAINT fin_pix_webhook_hooks_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_pix_webhook_hooks_token_check CHECK (token_sha256 ~ '^[0-9a-f]{64}$'::text),
    CONSTRAINT fin_pix_webhook_hooks_revoked_check CHECK ((revoked_at IS NULL) = (revoked_by IS NULL)),
    CONSTRAINT fin_pix_webhook_hooks_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200
      AND pg_catalog.char_length(COALESCE(revoked_by, '')) <= 200 AND pg_catalog.char_length(COALESCE(updated_by, '')) <= 200)
);

CREATE INDEX fin_unapplied_payments_scope_status_idx ON public.fin_unapplied_payments USING btree (tenant_id, company_id, status, created_at DESC);
CREATE INDEX fin_unapplied_payments_charge_idx ON public.fin_unapplied_payments USING btree (tenant_id, company_id, charge_id);
CREATE UNIQUE INDEX fin_pix_webhook_hooks_one_active ON public.fin_pix_webhook_hooks USING btree (tenant_id, company_id)
  WHERE ((activated_at IS NOT NULL) AND (revoked_at IS NULL));

-- 2. PaymentIntent do Stripe na cobrança --------------------------------------------------------------

ALTER TABLE public.fin_charges ADD COLUMN provider_payment_ref text;
ALTER TABLE public.fin_charges ADD CONSTRAINT fin_charges_provider_payment_ref_check
  CHECK ((provider_payment_ref IS NULL) OR (pg_catalog.btrim(provider_payment_ref) <> '' AND pg_catalog.char_length(provider_payment_ref) <= 255));
CREATE UNIQUE INDEX fin_charges_provider_payment_ref_key ON public.fin_charges USING btree (provider, provider_payment_ref) WHERE (provider_payment_ref IS NOT NULL);

-- 3. Guardas -----------------------------------------------------------------------------------------

CREATE FUNCTION dz23_private.fin_unapplied_payment_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'FIN_UNAPPLIED_PAYMENT_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_FIN_UNAPPLIED_PAYMENT_IMMUTABLE',
      DETAIL = 'Pagamento sem título é dinheiro recebido: não é apagado.';
  END IF;
  IF OLD.status <> 'pendente' OR NEW.status <> 'resolvido'
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.charge_id IS DISTINCT FROM OLD.charge_id
     OR NEW.installment_id IS DISTINCT FROM OLD.installment_id
     OR NEW.provider IS DISTINCT FROM OLD.provider
     OR NEW.provider_charge_id IS DISTINCT FROM OLD.provider_charge_id
     OR NEW.amount_cents IS DISTINCT FROM OLD.amount_cents
     OR NEW.paid_at IS DISTINCT FROM OLD.paid_at
     OR NEW.paid_on IS DISTINCT FROM OLD.paid_on
     OR NEW.reason IS DISTINCT FROM OLD.reason
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'FIN_UNAPPLIED_PAYMENT_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_FIN_UNAPPLIED_PAYMENT_IMMUTABLE',
      DETAIL = 'Pagamento sem título só passa de pendente para resolvido, uma vez, sem mudar o valor nem a origem.';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.fin_unapplied_payment_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_unapplied_payment_guard() FROM PUBLIC;
CREATE TRIGGER trg_fin_unapplied_payments_guard BEFORE UPDATE OR DELETE ON public.fin_unapplied_payments FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_unapplied_payment_guard();

CREATE FUNCTION dz23_private.fin_pix_webhook_hook_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'FIN_PIX_WEBHOOK_HOOK_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_FIN_PIX_WEBHOOK_HOOK_IMMUTABLE',
      DETAIL = 'Token do webhook do Pix é revogado, nunca apagado.';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.token_sha256 IS DISTINCT FROM OLD.token_sha256
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR (OLD.activated_at IS NOT NULL AND NEW.activated_at IS DISTINCT FROM OLD.activated_at)
     OR (OLD.revoked_at IS NOT NULL AND (NEW.revoked_at IS DISTINCT FROM OLD.revoked_at OR NEW.revoked_by IS DISTINCT FROM OLD.revoked_by))
     OR (OLD.revoked_at IS NOT NULL AND NEW.activated_at IS DISTINCT FROM OLD.activated_at) THEN
    RAISE EXCEPTION 'FIN_PIX_WEBHOOK_HOOK_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_FIN_PIX_WEBHOOK_HOOK_IMMUTABLE',
      DETAIL = 'Token do webhook do Pix só ganha a ativação e a revogação, uma vez cada.';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.fin_pix_webhook_hook_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_pix_webhook_hook_guard() FROM PUBLIC;
CREATE TRIGGER trg_fin_pix_webhook_hooks_guard BEFORE UPDATE OR DELETE ON public.fin_pix_webhook_hooks FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_pix_webhook_hook_guard();

CREATE FUNCTION dz23_private.fin_charge_payment_ref_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF OLD.provider_payment_ref IS NOT NULL AND NEW.provider_payment_ref IS DISTINCT FROM OLD.provider_payment_ref THEN
    RAISE EXCEPTION 'FIN_CHARGE_PAYMENT_REF_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_FIN_CHARGE_PAYMENT_REF_IMMUTABLE',
      DETAIL = 'O pagamento da cobrança no provedor é gravado uma vez.';
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.fin_charge_payment_ref_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_charge_payment_ref_guard() FROM PUBLIC;
CREATE TRIGGER trg_fin_charges_payment_ref_guard BEFORE UPDATE OF provider_payment_ref ON public.fin_charges FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_charge_payment_ref_guard();

-- 4. RLS e privilégios -------------------------------------------------------------------------------

ALTER TABLE public.fin_unapplied_payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fin_unapplied_payments FORCE ROW LEVEL SECURITY;
CREATE POLICY fin_unapplied_payments_app_select ON public.fin_unapplied_payments FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_unapplied_payments_app_insert ON public.fin_unapplied_payments FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_unapplied_payments_app_update ON public.fin_unapplied_payments FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_unapplied_payments_migrator ON public.fin_unapplied_payments TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.fin_pix_webhook_hooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fin_pix_webhook_hooks FORCE ROW LEVEL SECURITY;
CREATE POLICY fin_pix_webhook_hooks_app_select ON public.fin_pix_webhook_hooks FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_pix_webhook_hooks_app_insert ON public.fin_pix_webhook_hooks FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_pix_webhook_hooks_app_update ON public.fin_pix_webhook_hooks FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_pix_webhook_hooks_migrator ON public.fin_pix_webhook_hooks TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Privilégio mínimo: desfaz o ALTER DEFAULT PRIVILEGES do ambiente antes do GRANT.
REVOKE ALL ON TABLE public.fin_unapplied_payments FROM PUBLIC;
REVOKE ALL ON TABLE public.fin_unapplied_payments FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.fin_pix_webhook_hooks FROM PUBLIC;
REVOKE ALL ON TABLE public.fin_pix_webhook_hooks FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.fin_unapplied_payments TO dz23_app;
GRANT UPDATE (status, resolution, resolution_installment_id, resolution_settlement_id, resolution_note, resolved_by, resolved_at, updated_by) ON TABLE public.fin_unapplied_payments TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.fin_pix_webhook_hooks TO dz23_app;
GRANT UPDATE (activated_at, revoked_at, revoked_by, updated_by) ON TABLE public.fin_pix_webhook_hooks TO dz23_app;
GRANT UPDATE (provider_payment_ref) ON TABLE public.fin_charges TO dz23_app;

-- 5. Funções SECURITY DEFINER (o webhook não tem sessão: devolvem SÓ a empresa) -----------------------

-- Dono da cobrança pelo provedor lógico (pix_bcb, stripe, parceiro_<id>) e o id do provedor; também pelo
-- PaymentIntent gravado na cobrança paga (estorno do Stripe sem chargeId). O id exato tem preferência.
CREATE FUNCTION dz23_private.find_charge_owner(p_provider text, p_provider_charge_id text) RETURNS TABLE(tenant_id text, company_id text)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $owner$
BEGIN
  IF p_provider IS NULL OR p_provider !~ '^(pix_bcb|stripe|parceiro_[a-z0-9_]{1,40})$'
     OR p_provider_charge_id IS NULL OR pg_catalog.char_length(p_provider_charge_id) NOT BETWEEN 1 AND 255 THEN
    RETURN;
  END IF;
  RETURN QUERY
    SELECT c.tenant_id, c.company_id
      FROM public.fin_charges AS c
     WHERE c.provider = p_provider
       AND (c.provider_charge_id = p_provider_charge_id OR c.provider_payment_ref = p_provider_charge_id)
     ORDER BY (c.provider_charge_id = p_provider_charge_id) DESC NULLS LAST
     LIMIT 1;
END;
$owner$;
ALTER FUNCTION dz23_private.find_charge_owner(text, text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.find_charge_owner(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.find_charge_owner(text, text) TO dz23_app;

-- Dono da cobrança pelo id do DZ23 que o provedor devolveu (metadata do Stripe), só se o provedor bate.
CREATE FUNCTION dz23_private.find_charge_owner_by_id(p_provider text, p_charge_id uuid) RETURNS TABLE(tenant_id text, company_id text)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $owner$
BEGIN
  IF p_provider IS NULL OR p_charge_id IS NULL THEN
    RETURN;
  END IF;
  RETURN QUERY
    SELECT c.tenant_id, c.company_id
      FROM public.fin_charges AS c
     WHERE c.id = p_charge_id AND c.provider = p_provider
     LIMIT 1;
END;
$owner$;
ALTER FUNCTION dz23_private.find_charge_owner_by_id(text, uuid) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.find_charge_owner_by_id(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.find_charge_owner_by_id(text, uuid) TO dz23_app;

-- Dono do token do caminho do webhook do Pix (pelo SHA-256), enquanto não revogado.
CREATE FUNCTION dz23_private.find_pix_webhook_owner(p_token_sha256 text) RETURNS TABLE(tenant_id text, company_id text)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $owner$
BEGIN
  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN;
  END IF;
  RETURN QUERY
    SELECT h.tenant_id, h.company_id
      FROM public.fin_pix_webhook_hooks AS h
     WHERE h.token_sha256 = p_token_sha256 AND h.revoked_at IS NULL
     LIMIT 1;
END;
$owner$;
ALTER FUNCTION dz23_private.find_pix_webhook_owner(text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.find_pix_webhook_owner(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.find_pix_webhook_owner(text) TO dz23_app;

-- 6. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ---------------------------------
DO $f3e5_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_app oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_app');
  v_table text;
  v_policies text[];
  v_role text;
  v_column text;
  v_name text;
  v_function regprocedure;
  v_allowed text[];
BEGIN
  FOREACH v_table IN ARRAY ARRAY['fin_unapplied_payments', 'fin_pix_webhook_hooks'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class AS c
       WHERE c.oid = ('public.' || v_table)::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F3_PAGAMENTOS_SEM_TITULO_RLS_MISSING:%', v_table;
    END IF;
    v_policies := ARRAY[v_table || '_app_select', v_table || '_app_insert', v_table || '_app_update', v_table || '_migrator'];
    IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p
         WHERE p.polrelid = ('public.' || v_table)::pg_catalog.regclass AND p.polname = ANY (v_policies)) <> pg_catalog.cardinality(v_policies)
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS p
                   WHERE p.polrelid = ('public.' || v_table)::pg_catalog.regclass AND NOT (p.polname = ANY (v_policies))) THEN
      RAISE EXCEPTION 'DZ23_F3_PAGAMENTOS_SEM_TITULO_POLICY_MISSING:%', v_table;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(v_role, 'public.' || v_table, 'DELETE,TRUNCATE,REFERENCES,TRIGGER')
         OR (v_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(v_role, 'public.' || v_table, 'SELECT,INSERT,UPDATE')) THEN
        RAISE EXCEPTION 'DZ23_F3_PAGAMENTOS_SEM_TITULO_PRIVILEGE:%:%', v_role, v_table;
      END IF;
    END LOOP;
    IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || v_table, 'SELECT')
       OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || v_table, 'INSERT') THEN
      RAISE EXCEPTION 'DZ23_F3_PAGAMENTOS_SEM_TITULO_PRIVILEGE:dz23_app:%.missing', v_table;
    END IF;
    v_allowed := CASE v_table
      WHEN 'fin_unapplied_payments' THEN ARRAY['status', 'resolution', 'resolution_installment_id', 'resolution_settlement_id', 'resolution_note', 'resolved_by', 'resolved_at', 'updated_by']
      ELSE ARRAY['activated_at', 'revoked_at', 'revoked_by', 'updated_by'] END;
    SELECT a.attname INTO v_column
      FROM pg_catalog.pg_attribute AS a
     WHERE a.attrelid = ('public.' || v_table)::pg_catalog.regclass AND a.attnum > 0 AND NOT a.attisdropped
       AND NOT (a.attname = ANY (v_allowed))
       AND pg_catalog.has_column_privilege('dz23_app', 'public.' || v_table, a.attname, 'UPDATE')
     LIMIT 1;
    IF v_column IS NOT NULL THEN
      RAISE EXCEPTION 'DZ23_F3_PAGAMENTOS_SEM_TITULO_PRIVILEGE:dz23_app:%.%', v_table, v_column;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_column_privilege('dz23_app', 'public.fin_charges', 'provider_payment_ref', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F3_PAGAMENTOS_SEM_TITULO_PRIVILEGE:dz23_app:fin_charges.provider_payment_ref.missing';
  END IF;

  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
       WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
         AND ((t.tgrelid = 'public.fin_unapplied_payments'::pg_catalog.regclass AND t.tgname = 'trg_fin_unapplied_payments_guard')
           OR (t.tgrelid = 'public.fin_pix_webhook_hooks'::pg_catalog.regclass AND t.tgname = 'trg_fin_pix_webhook_hooks_guard')
           OR (t.tgrelid = 'public.fin_charges'::pg_catalog.regclass AND t.tgname = 'trg_fin_charges_payment_ref_guard'))) <> 3 THEN
    RAISE EXCEPTION 'DZ23_F3_PAGAMENTOS_SEM_TITULO_TRIGGER_MISSING';
  END IF;

  -- Guardas: dono dz23_migrator, search_path fixo, SECURITY INVOKER, nada para PUBLIC nem para o app.
  FOREACH v_function IN ARRAY ARRAY['dz23_private.fin_unapplied_payment_guard()'::pg_catalog.regprocedure,
                                    'dz23_private.fin_pix_webhook_hook_guard()'::pg_catalog.regprocedure,
                                    'dz23_private.fin_charge_payment_ref_guard()'::pg_catalog.regprocedure] LOOP
    IF NOT EXISTS (
         SELECT 1 FROM pg_catalog.pg_proc AS p
          WHERE p.oid = v_function AND p.proowner = v_migrator AND NOT p.prosecdef
            AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
      RAISE EXCEPTION 'DZ23_F3_PAGAMENTOS_SEM_TITULO_FUNCTION_UNSAFE:%', v_function;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p
                WHERE p.oid = v_function
                  AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee IN (0, v_app)))) THEN
      RAISE EXCEPTION 'DZ23_F3_PAGAMENTOS_SEM_TITULO_FUNCTION_PUBLIC:%', v_function;
    END IF;
  END LOOP;

  -- Donos: SECURITY DEFINER, dono dz23_migrator, search_path fixo, EXECUTE só para dz23_app.
  FOREACH v_function IN ARRAY ARRAY['dz23_private.find_charge_owner(text, text)'::pg_catalog.regprocedure,
                                    'dz23_private.find_charge_owner_by_id(text, uuid)'::pg_catalog.regprocedure,
                                    'dz23_private.find_pix_webhook_owner(text)'::pg_catalog.regprocedure] LOOP
    IF NOT EXISTS (
         SELECT 1 FROM pg_catalog.pg_proc AS p
          WHERE p.oid = v_function AND p.proowner = v_migrator AND p.prosecdef
            AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
      RAISE EXCEPTION 'DZ23_F3_PAGAMENTOS_SEM_TITULO_FUNCTION_UNSAFE:%', v_function;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p
                WHERE p.oid = v_function
                  AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0))) THEN
      RAISE EXCEPTION 'DZ23_F3_PAGAMENTOS_SEM_TITULO_FUNCTION_PUBLIC:%', v_function;
    END IF;
    IF NOT pg_catalog.has_function_privilege('dz23_app', v_function, 'EXECUTE') THEN
      RAISE EXCEPTION 'DZ23_F3_PAGAMENTOS_SEM_TITULO_FUNCTION_ROLE:dz23_app:%', v_function;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_function_privilege(v_role, v_function, 'EXECUTE') THEN
        RAISE EXCEPTION 'DZ23_F3_PAGAMENTOS_SEM_TITULO_FUNCTION_ROLE:%:%', v_role, v_function;
      END IF;
    END LOOP;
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
    RAISE EXCEPTION 'DZ23_F3_PAGAMENTOS_SEM_TITULO_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f3e5_check$;

SET LOCAL search_path TO DEFAULT;
