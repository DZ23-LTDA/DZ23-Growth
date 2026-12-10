-- F3-D6: DDA — boletos emitidos contra a empresa (Débito Direto Autorizado) que viram contas a pagar
-- sugeridas. Migração para a frente; roda na transação do motor, como dz23_migrator. Só cria (1 tabela,
-- 1 função de gatilho, gatilho e índices); não altera tabela existente nem apaga dado.
--
--   - fin_dda_boletos: um boleto que o parceiro (DDA) listou contra a empresa. A rotina `dda-sync` (diária,
--     7h) guarda os NOVOS; o mesmo boleto do parceiro entra uma vez por empresa
--     (UNIQUE (tenant_id, company_id, provider, provider_boleto_id) — sincronizar de novo não duplica).
--     Situação: novo → lancado (virou título a pagar, origem 'dda') | vinculado (ligado a um título já
--     lançado, mesmo fornecedor e valor) | ignorado (com motivo) → pago (a parcela ligada foi paga).
--     A linha digitável fica no boleto (só dígitos) e a parcela ligada aponta para ele: uma parcela, um
--     boleto (índice único parcial). `linha_valida` = dígitos verificadores conferidos pelo app ao guardar;
--     `warning` = o aviso que a tela mostra (linha inválida, valor da linha diferente, documento fora do
--     formato).
--
-- Proteções (o app confere tudo antes; o banco confere de novo e vale até para o dono):
--   1. RLS ligado e forçado; políticas fin_dda_boletos_app_select|insert|update pela empresa da transação e
--      fin_dda_boletos_migrator. Sem DELETE para ninguém do app.
--   2. FK COMPOSTAS (tenant_id, company_id, ...) para a parcela e para a pessoa (fornecedor).
--   3. Gatilho: só entra 'novo'; os dados do boleto não mudam; transições conferidas; a parcela é gravada
--      uma vez; linha inválida não liga; a parcela ligada é A PAGAR e tem o MESMO valor aberto do boleto.
--   4. Privilégio mínimo: SELECT/INSERT e UPDATE só nas colunas de decisão.
-- Nenhuma função SECURITY DEFINER: a rotina roda como dz23_app no escopo de cada empresa (withTenantScope).
-- Bloco final (falha fechada): RLS, políticas, privilégios, gatilho, função (dono, search_path, ACL) e dono
-- (proowner) de TODA função SECURITY DEFINER dos esquemas da aplicação.
--
-- lock_timeout curto: CREATE TABLE/INDEX/TRIGGER pegam trava rápida; as FKs para fin_installments e
-- parties pedem SHARE ROW EXCLUSIVE nelas — com fila, falha rápido.
-- Reversão manual: scripts/down/20261203001500_f3_dda.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3d6_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_DDA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.fin_installments') IS NULL OR pg_catalog.to_regclass('public.parties') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_DDA_DEPENDENCY_MISSING:%', 'parcelas (fin_installments) e pessoas (parties)'
      USING HINT = 'As migrações até a 20261203000300 precisam estar aplicadas.';
  END IF;
END
$f3d6_role$;

-- 1. Tabela ------------------------------------------------------------------------------------------

CREATE TABLE public.fin_dda_boletos (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    provider text NOT NULL,
    provider_boleto_id text NOT NULL,
    beneficiary_name text NOT NULL,
    beneficiary_document text NOT NULL,
    amount_cents bigint NOT NULL,
    due_date date NOT NULL,
    linha_digitavel text NOT NULL,
    linha_valida boolean NOT NULL,
    warning text,
    status text DEFAULT 'novo'::text NOT NULL,
    installment_id uuid,
    party_id uuid,
    ignore_reason text,
    decided_at timestamp with time zone,
    decided_by text,
    first_seen_at timestamp with time zone DEFAULT now() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT fin_dda_boletos_pkey PRIMARY KEY (id),
    CONSTRAINT fin_dda_boletos_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fin_dda_boletos_provider_key UNIQUE (tenant_id, company_id, provider, provider_boleto_id),
    CONSTRAINT fin_dda_boletos_installment_fkey FOREIGN KEY (tenant_id, company_id, installment_id) REFERENCES public.fin_installments(tenant_id, company_id, id),
    CONSTRAINT fin_dda_boletos_party_fkey FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES public.parties(tenant_id, company_id, id),
    CONSTRAINT fin_dda_boletos_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_dda_boletos_provider_check CHECK (provider ~ '^parceiro_[a-z0-9_]{1,40}$'::text),
    CONSTRAINT fin_dda_boletos_provider_boleto_id_check CHECK (pg_catalog.char_length(provider_boleto_id) BETWEEN 1 AND 255),
    CONSTRAINT fin_dda_boletos_beneficiary_check CHECK (pg_catalog.btrim(beneficiary_name) <> '' AND pg_catalog.char_length(beneficiary_name) <= 200
      AND beneficiary_document ~ '^[0-9A-Z]{0,20}$'::text),
    CONSTRAINT fin_dda_boletos_amount_check CHECK (amount_cents BETWEEN 0 AND 9007199254740991),
    CONSTRAINT fin_dda_boletos_linha_check CHECK (linha_digitavel ~ '^[0-9]{0,60}$'::text),
    CONSTRAINT fin_dda_boletos_status_check CHECK (status = ANY (ARRAY['novo'::text, 'lancado'::text, 'vinculado'::text, 'ignorado'::text, 'pago'::text])),
    CONSTRAINT fin_dda_boletos_link_check CHECK (((status = ANY (ARRAY['novo'::text, 'ignorado'::text])) = (installment_id IS NULL))),
    CONSTRAINT fin_dda_boletos_ignore_check CHECK (((status = 'ignorado'::text) = (ignore_reason IS NOT NULL))
      AND ((ignore_reason IS NULL) OR (pg_catalog.btrim(ignore_reason) <> '' AND pg_catalog.char_length(ignore_reason) <= 500))),
    CONSTRAINT fin_dda_boletos_decision_check CHECK (((status = 'novo'::text) = (decided_at IS NULL)) AND ((decided_at IS NULL) = (decided_by IS NULL))),
    CONSTRAINT fin_dda_boletos_text_length_check CHECK (pg_catalog.char_length(COALESCE(warning, '')) <= 500),
    CONSTRAINT fin_dda_boletos_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200
      AND ((updated_by IS NULL) OR (pg_catalog.btrim(updated_by) <> '' AND pg_catalog.char_length(updated_by) <= 200))
      AND ((decided_by IS NULL) OR (pg_catalog.btrim(decided_by) <> '' AND pg_catalog.char_length(decided_by) <= 200)))
);

CREATE UNIQUE INDEX fin_dda_boletos_installment_key ON public.fin_dda_boletos USING btree (tenant_id, company_id, installment_id) WHERE (installment_id IS NOT NULL);
CREATE INDEX fin_dda_boletos_status_due_idx ON public.fin_dda_boletos USING btree (tenant_id, company_id, status, due_date);
CREATE INDEX fin_dda_boletos_document_idx ON public.fin_dda_boletos USING btree (tenant_id, company_id, beneficiary_document);
CREATE INDEX fin_dda_boletos_party_idx ON public.fin_dda_boletos USING btree (tenant_id, company_id, party_id) WHERE (party_id IS NOT NULL);

-- 2. Guarda ------------------------------------------------------------------------------------------

CREATE FUNCTION dz23_private.fin_dda_boleto_guard() RETURNS trigger
    LANGUAGE plpgsql SECURITY INVOKER
    SET search_path = pg_catalog
    AS $fn$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'novo' OR NEW.installment_id IS NOT NULL OR NEW.decided_at IS NOT NULL THEN
      RAISE EXCEPTION 'DZ23_DDA_INSERT_STATUS: o boleto do DDA entra como novo, sem parcela e sem decisão'
        USING ERRCODE = '23514', HINT = 'DZ23_DDA_INSERT_STATUS';
    END IF;
    RETURN NEW;
  END IF;

  -- Os dados do boleto vêm do parceiro e não mudam depois de guardados.
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.provider IS DISTINCT FROM OLD.provider OR NEW.provider_boleto_id IS DISTINCT FROM OLD.provider_boleto_id
     OR NEW.beneficiary_name IS DISTINCT FROM OLD.beneficiary_name OR NEW.beneficiary_document IS DISTINCT FROM OLD.beneficiary_document
     OR NEW.amount_cents IS DISTINCT FROM OLD.amount_cents OR NEW.due_date IS DISTINCT FROM OLD.due_date
     OR NEW.linha_digitavel IS DISTINCT FROM OLD.linha_digitavel OR NEW.linha_valida IS DISTINCT FROM OLD.linha_valida
     OR NEW.warning IS DISTINCT FROM OLD.warning OR NEW.first_seen_at IS DISTINCT FROM OLD.first_seen_at
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR (OLD.installment_id IS NOT NULL AND NEW.installment_id IS DISTINCT FROM OLD.installment_id)
     OR (OLD.status <> 'novo' AND (NEW.party_id IS DISTINCT FROM OLD.party_id OR NEW.ignore_reason IS DISTINCT FROM OLD.ignore_reason
         OR NEW.decided_at IS DISTINCT FROM OLD.decided_at OR NEW.decided_by IS DISTINCT FROM OLD.decided_by)) THEN
    RAISE EXCEPTION 'DZ23_DDA_IMMUTABLE: os dados do boleto e a decisão já tomada não mudam'
      USING ERRCODE = '23514', HINT = 'DZ23_DDA_IMMUTABLE';
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
       (OLD.status = 'novo' AND NEW.status = ANY (ARRAY['lancado', 'vinculado', 'ignorado']))
    OR (OLD.status = ANY (ARRAY['lancado', 'vinculado']) AND NEW.status = 'pago')) THEN
    RAISE EXCEPTION 'DZ23_DDA_TRANSITION: % → % não é permitido', OLD.status, NEW.status
      USING ERRCODE = '23514', HINT = 'DZ23_DDA_TRANSITION';
  END IF;

  IF OLD.status = 'novo' AND NEW.status = ANY (ARRAY['lancado', 'vinculado']) THEN
    IF NOT NEW.linha_valida THEN
      RAISE EXCEPTION 'DZ23_DDA_LINHA_INVALIDA: boleto com linha digitável inválida não vira conta a pagar'
        USING ERRCODE = '23514', HINT = 'DZ23_DDA_LINHA_INVALIDA';
    END IF;
    -- Consulta de tempo de execução (não é trava de migração): PERFORM/IF FOUND, como a 000700, a 000900 e a 001400.
    PERFORM 1 FROM public.fin_installments AS i JOIN public.fin_documents AS d
        ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
     WHERE i.tenant_id = NEW.tenant_id AND i.company_id = NEW.company_id AND i.id = NEW.installment_id
       AND d.direction = 'pagar' AND d.status = 'ativo' AND i.status = ANY (ARRAY['aberta', 'parcial'])
       AND (i.amount_cents - i.paid_cents) = NEW.amount_cents;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'DZ23_DDA_INSTALLMENT_MISMATCH: a parcela precisa ser a pagar, em aberto e com o valor do boleto'
        USING ERRCODE = '23514', HINT = 'DZ23_DDA_INSTALLMENT_MISMATCH';
    END IF;
  END IF;

  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END
$fn$;

ALTER FUNCTION dz23_private.fin_dda_boleto_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_dda_boleto_guard() FROM PUBLIC;

CREATE TRIGGER trg_fin_dda_boletos_guard BEFORE INSERT OR UPDATE ON public.fin_dda_boletos FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_dda_boleto_guard();

-- 3. RLS e privilégios -------------------------------------------------------------------------------

ALTER TABLE public.fin_dda_boletos ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fin_dda_boletos FORCE ROW LEVEL SECURITY;
CREATE POLICY fin_dda_boletos_app_select ON public.fin_dda_boletos FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_dda_boletos_app_insert ON public.fin_dda_boletos FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_dda_boletos_app_update ON public.fin_dda_boletos FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_dda_boletos_migrator ON public.fin_dda_boletos TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Privilégio mínimo: desfaz o ALTER DEFAULT PRIVILEGES do ambiente (que daria DELETE/TRUNCATE ao app)
-- antes do GRANT.
REVOKE ALL ON TABLE public.fin_dda_boletos FROM PUBLIC;
REVOKE ALL ON TABLE public.fin_dda_boletos FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.fin_dda_boletos TO dz23_app;
GRANT UPDATE (status, installment_id, party_id, ignore_reason, decided_at, decided_by, updated_at, updated_by) ON TABLE public.fin_dda_boletos TO dz23_app;

-- 4. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ---------------------------------
DO $f3d6_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_app oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_app');
  v_policies text[] := ARRAY['fin_dda_boletos_app_select', 'fin_dda_boletos_app_insert', 'fin_dda_boletos_app_update', 'fin_dda_boletos_migrator'];
  v_updatable text[] := ARRAY['status', 'installment_id', 'party_id', 'ignore_reason', 'decided_at', 'decided_by', 'updated_at', 'updated_by'];
  v_role text;
  v_column text;
  v_name text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class AS c
     WHERE c.oid = 'public.fin_dda_boletos'::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
    RAISE EXCEPTION 'DZ23_F3_DDA_RLS_MISSING:fin_dda_boletos';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p
       WHERE p.polrelid = 'public.fin_dda_boletos'::pg_catalog.regclass AND p.polname = ANY (v_policies)) <> pg_catalog.cardinality(v_policies)
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS p
                 WHERE p.polrelid = 'public.fin_dda_boletos'::pg_catalog.regclass AND NOT (p.polname = ANY (v_policies))) THEN
    RAISE EXCEPTION 'DZ23_F3_DDA_POLICY_MISSING:fin_dda_boletos';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_table_privilege(v_role, 'public.fin_dda_boletos', 'DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR (v_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(v_role, 'public.fin_dda_boletos', 'SELECT,INSERT,UPDATE')) THEN
      RAISE EXCEPTION 'DZ23_F3_DDA_PRIVILEGE:%:fin_dda_boletos', v_role;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.fin_dda_boletos', 'SELECT')
     OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.fin_dda_boletos', 'INSERT') THEN
    RAISE EXCEPTION 'DZ23_F3_DDA_APP_ACCESS_MISSING:fin_dda_boletos';
  END IF;
  SELECT a.attname INTO v_column
    FROM pg_catalog.pg_attribute AS a
   WHERE a.attrelid = 'public.fin_dda_boletos'::pg_catalog.regclass AND a.attnum > 0 AND NOT a.attisdropped
     AND NOT (a.attname = ANY (v_updatable))
     AND pg_catalog.has_column_privilege('dz23_app', 'public.fin_dda_boletos', a.attname, 'UPDATE')
   LIMIT 1;
  IF v_column IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F3_DDA_PRIVILEGE:dz23_app:fin_dda_boletos.%', v_column;
  END IF;

  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
       WHERE NOT t.tgisinternal AND t.tgenabled <> 'D' AND t.tgname = 'trg_fin_dda_boletos_guard'
         AND t.tgrelid = 'public.fin_dda_boletos'::pg_catalog.regclass) <> 1 THEN
    RAISE EXCEPTION 'DZ23_F3_DDA_TRIGGER_MISSING';
  END IF;
  IF NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_index AS i
        WHERE i.indexrelid = 'public.fin_dda_boletos_installment_key'::pg_catalog.regclass AND i.indisunique AND i.indpred IS NOT NULL) THEN
    RAISE EXCEPTION 'DZ23_F3_DDA_INDEX_MISSING:fin_dda_boletos_installment_key';
  END IF;

  -- Guarda: dono dz23_migrator, search_path fixo, SECURITY INVOKER, nada para PUBLIC nem para o app.
  IF NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc AS p
        WHERE p.oid = 'dz23_private.fin_dda_boleto_guard()'::pg_catalog.regprocedure AND p.proowner = v_migrator AND NOT p.prosecdef
          AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
    RAISE EXCEPTION 'DZ23_F3_DDA_FUNCTION_UNSAFE:dz23_private.fin_dda_boleto_guard()';
  END IF;
  IF EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc AS p, pg_catalog.aclexplode(p.proacl) AS acl
        WHERE p.oid = 'dz23_private.fin_dda_boleto_guard()'::pg_catalog.regprocedure AND acl.grantee = v_app) THEN
    RAISE EXCEPTION 'DZ23_F3_DDA_FUNCTION_APP:dz23_private.fin_dda_boleto_guard()';
  END IF;
  IF EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc AS p
        WHERE p.oid = 'dz23_private.fin_dda_boleto_guard()'::pg_catalog.regprocedure
          AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0))) THEN
    RAISE EXCEPTION 'DZ23_F3_DDA_FUNCTION_PUBLIC:dz23_private.fin_dda_boleto_guard()';
  END IF;

  -- Dono (proowner) de TODA função SECURITY DEFINER dos esquemas da aplicação: dz23_migrator.
  SELECT pg_catalog.format('%I.%I(%s)', n.nspname, p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid))
    INTO v_name
    FROM pg_catalog.pg_proc AS p
    JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
   WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')
     AND p.proowner IS DISTINCT FROM v_migrator
   LIMIT 1;
  IF v_name IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F3_DDA_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f3d6_check$;

SET LOCAL search_path TO DEFAULT;
