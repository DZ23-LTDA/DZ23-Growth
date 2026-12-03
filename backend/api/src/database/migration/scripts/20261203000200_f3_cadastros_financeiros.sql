-- F3-B1: cadastros do financeiro — categorias (receita/despesa, grupo do DRE, até 3 níveis), centros de
-- custo, contas bancárias (saldo inicial em centavos) e configurações por empresa (multa e juros padrão,
-- contas do PDV, da cobrança e do pagamento em lote). Migração para a frente; roda na transação do motor,
-- como dz23_migrator. Só cria (4 tabelas, 5 funções, gatilhos e índices) e grava os padrões de cada
-- empresa; não altera tabela existente nem apaga dado.
--
-- Proteções:
--   1. RLS ligado e forçado nas 4 tabelas; políticas <tabela>_app_select|insert|update pela empresa da
--      transação (dz23.tenant_id/dz23.company_id; sem escopo, nada) e <tabela>_migrator. Sem política nem
--      privilégio de DELETE: cadastro financeiro é desativado (active = false), nunca apagado, para não
--      sumir referência de título, extrato ou relatório.
--   2. FK COMPOSTAS (tenant_id, company_id, <ref>_id): categoria-mãe e as contas das configurações são
--      sempre da mesma empresa, mesmo que alguém acerte o id de outra. Toda tabela com id tem
--      UNIQUE (tenant_id, company_id, id) para as FKs das tarefas seguintes (títulos, razão, extratos).
--   3. Privilégio mínimo: dz23_app com SELECT e INSERT e UPDATE só nas colunas editáveis (id, empresa,
--      autoria, system_key e legacy_source não mudam pelo app); sem TRUNCATE/REFERENCES/TRIGGER; os
--      demais papéis de execução não alcançam as tabelas.
--   4. Regras no banco (valem até para o dono): dinheiro em bigint centavos dentro do inteiro seguro do
--      JavaScript; nome de categoria único por (empresa, mãe, nome sem espaços nas pontas e sem
--      maiúsculas); profundidade até 3, sem ciclo e mãe do mesmo tipo (gatilho, com trava por empresa
--      para duas gravações simultâneas não fecharem um ciclo); categoria de sistema (system_key) não muda
--      tipo, grupo do DRE nem chave e não é desativada, e só nasce pelos padrões; uma só conta padrão por
--      empresa (índice parcial) e conta padrão sempre ativa; updated_at e search_text pelo banco.
--   5. dz23_private.deterministic_uuid(info, partes): o MESMO id de deterministicUuid
--      (backend/shared/src/deterministic-id.ts) — HKDF-SHA256 só com sha256() do Postgres (sem
--      extensão), conferido por f3-cadastros-financeiros.integration.test.ts. As tarefas seguintes (C3)
--      podem usar.
--   6. dz23_private.f3_provision_finance_defaults(p_tenant_id, p_company_id): plano padrão de 22
--      categorias (IGUAL a backend/api/src/finance/setup/default-chart.ts; o teste estático compara),
--      conta "Caixa da empresa" (padrão, saldo 0, aberta no dia de Brasília) e configurações. Ids por
--      HKDF + ON CONFLICT DO NOTHING: idempotente e não desfaz o que a empresa mudou depois. SECURITY
--      DEFINER, dono dz23_migrator, search_path fixo, sem ler variáveis de sessão (confere que a empresa
--      é do inquilino passado). EXECUTE para dz23_app: a criação de empresa (adicionar empresa,
--      provisionamento da assinatura, dono inicial) chama na MESMA transação. A migração chama para
--      todas as empresas que já existem.
-- Bloco final (falha fechada): RLS, políticas, privilégios, gatilhos, funções (dono, search_path, ACL),
-- padrões em toda empresa e dono (proowner) de TODA função SECURITY DEFINER dos esquemas da aplicação.
--
-- lock_timeout curto: CREATE TABLE/INDEX/TRIGGER pegam trava rápida; com fila de bloqueio, falha rápido
-- em vez de parar a API. Reversão manual: scripts/down/20261203000200_f3_cadastros_financeiros.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3b1_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_CADASTROS_FINANCEIROS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regprocedure('dz23_private.search_normalize(text)') IS NULL
     OR pg_catalog.to_regclass('public.companies') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_CADASTROS_FINANCEIROS_DEPENDENCY_MISSING:%', 'busca (search_normalize) e empresas'
      USING HINT = 'As migrações até a 20261203000150 precisam estar aplicadas.';
  END IF;
END
$f3b1_role$;

-- 1. Tabelas -----------------------------------------------------------------------------------------

CREATE TABLE public.fin_categories (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    parent_id uuid,
    name text NOT NULL,
    kind text NOT NULL,
    dre_group text NOT NULL,
    system_key text,
    active boolean DEFAULT true NOT NULL,
    "position" integer DEFAULT 0 NOT NULL,
    legacy_source text,
    search_text text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT fin_categories_pkey PRIMARY KEY (id),
    CONSTRAINT fin_categories_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fin_categories_parent_fkey FOREIGN KEY (tenant_id, company_id, parent_id) REFERENCES public.fin_categories(tenant_id, company_id, id),
    CONSTRAINT fin_categories_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_categories_name_check CHECK (pg_catalog.btrim(name) <> '' AND pg_catalog.char_length(name) <= 120),
    CONSTRAINT fin_categories_kind_check CHECK (kind = ANY (ARRAY['receita'::text, 'despesa'::text])),
    CONSTRAINT fin_categories_dre_group_check CHECK (dre_group = ANY (ARRAY['receita_bruta'::text, 'deducoes'::text, 'custos'::text, 'despesas_operacionais'::text, 'receitas_financeiras'::text, 'despesas_financeiras'::text, 'outras_receitas'::text, 'outras_despesas'::text, 'impostos_sobre_lucro'::text, 'investimentos'::text, 'retiradas'::text])),
    CONSTRAINT fin_categories_system_key_check CHECK ((system_key IS NULL) OR (system_key ~ '^[a-z0-9_]{1,40}$'::text)),
    CONSTRAINT fin_categories_position_check CHECK ("position" BETWEEN 0 AND 100000),
    CONSTRAINT fin_categories_parent_self_check CHECK ((parent_id IS NULL) OR (parent_id <> id)),
    CONSTRAINT fin_categories_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200),
    CONSTRAINT fin_categories_text_length_check CHECK (pg_catalog.char_length(COALESCE(legacy_source, '')) <= 200)
);

CREATE TABLE public.fin_cost_centers (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    name text NOT NULL,
    code text,
    active boolean DEFAULT true NOT NULL,
    legacy_source text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT fin_cost_centers_pkey PRIMARY KEY (id),
    CONSTRAINT fin_cost_centers_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fin_cost_centers_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_cost_centers_name_check CHECK (pg_catalog.btrim(name) <> '' AND pg_catalog.char_length(name) <= 120),
    CONSTRAINT fin_cost_centers_code_check CHECK ((code IS NULL) OR (pg_catalog.btrim(code) <> '' AND pg_catalog.char_length(code) <= 20)),
    CONSTRAINT fin_cost_centers_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200),
    CONSTRAINT fin_cost_centers_text_length_check CHECK (pg_catalog.char_length(COALESCE(legacy_source, '')) <= 200)
);

CREATE TABLE public.fin_bank_accounts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    name text NOT NULL,
    kind text NOT NULL,
    bank_code text,
    branch text,
    account_number text,
    opening_balance_cents bigint DEFAULT 0 NOT NULL,
    opening_date date NOT NULL,
    is_default boolean DEFAULT false NOT NULL,
    active boolean DEFAULT true NOT NULL,
    legacy_source text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT fin_bank_accounts_pkey PRIMARY KEY (id),
    CONSTRAINT fin_bank_accounts_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fin_bank_accounts_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_bank_accounts_name_check CHECK (pg_catalog.btrim(name) <> '' AND pg_catalog.char_length(name) <= 120),
    CONSTRAINT fin_bank_accounts_kind_check CHECK (kind = ANY (ARRAY['corrente'::text, 'poupanca'::text, 'caixa'::text, 'cartao_credito'::text, 'aplicacao'::text, 'pagamento'::text])),
    CONSTRAINT fin_bank_accounts_bank_code_check CHECK ((bank_code IS NULL) OR (bank_code ~ '^[0-9]{3}$'::text)),
    CONSTRAINT fin_bank_accounts_branch_check CHECK ((branch IS NULL) OR (pg_catalog.btrim(branch) <> '' AND pg_catalog.char_length(branch) <= 20)),
    CONSTRAINT fin_bank_accounts_account_number_check CHECK ((account_number IS NULL) OR (pg_catalog.btrim(account_number) <> '' AND pg_catalog.char_length(account_number) <= 30)),
    CONSTRAINT fin_bank_accounts_opening_balance_check CHECK (opening_balance_cents BETWEEN (-9007199254740991) AND 9007199254740991),
    CONSTRAINT fin_bank_accounts_default_active_check CHECK ((NOT is_default) OR active),
    CONSTRAINT fin_bank_accounts_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200),
    CONSTRAINT fin_bank_accounts_text_length_check CHECK (pg_catalog.char_length(COALESCE(legacy_source, '')) <= 200)
);

CREATE TABLE public.fin_settings (
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    default_fine_bp integer DEFAULT 200 NOT NULL,
    default_interest_monthly_bp integer DEFAULT 100 NOT NULL,
    pos_cash_account_id uuid,
    pos_card_account_id uuid,
    charges_account_id uuid,
    payment_batch_account_id uuid,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_by text NOT NULL,
    CONSTRAINT fin_settings_pkey PRIMARY KEY (tenant_id, company_id),
    CONSTRAINT fin_settings_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_settings_fine_check CHECK (default_fine_bp BETWEEN 0 AND 1000),
    CONSTRAINT fin_settings_interest_check CHECK (default_interest_monthly_bp BETWEEN 0 AND 1000),
    CONSTRAINT fin_settings_author_check CHECK (pg_catalog.btrim(updated_by) <> '' AND pg_catalog.char_length(updated_by) <= 200),
    CONSTRAINT fin_settings_pos_cash_account_fkey FOREIGN KEY (tenant_id, company_id, pos_cash_account_id) REFERENCES public.fin_bank_accounts(tenant_id, company_id, id),
    CONSTRAINT fin_settings_pos_card_account_fkey FOREIGN KEY (tenant_id, company_id, pos_card_account_id) REFERENCES public.fin_bank_accounts(tenant_id, company_id, id),
    CONSTRAINT fin_settings_charges_account_fkey FOREIGN KEY (tenant_id, company_id, charges_account_id) REFERENCES public.fin_bank_accounts(tenant_id, company_id, id),
    CONSTRAINT fin_settings_payment_batch_account_fkey FOREIGN KEY (tenant_id, company_id, payment_batch_account_id) REFERENCES public.fin_bank_accounts(tenant_id, company_id, id)
);

CREATE UNIQUE INDEX fin_categories_name_key ON public.fin_categories USING btree (tenant_id, company_id, parent_id, pg_catalog.lower(pg_catalog.btrim(name))) NULLS NOT DISTINCT;
CREATE UNIQUE INDEX fin_categories_system_key_key ON public.fin_categories USING btree (tenant_id, company_id, system_key) WHERE (system_key IS NOT NULL);
CREATE INDEX fin_categories_scope_kind_idx ON public.fin_categories USING btree (tenant_id, company_id, kind, "position");
CREATE INDEX fin_categories_parent_idx ON public.fin_categories USING btree (tenant_id, company_id, parent_id) WHERE (parent_id IS NOT NULL);
CREATE UNIQUE INDEX fin_cost_centers_name_key ON public.fin_cost_centers USING btree (tenant_id, company_id, pg_catalog.lower(pg_catalog.btrim(name)));
CREATE UNIQUE INDEX fin_cost_centers_code_key ON public.fin_cost_centers USING btree (tenant_id, company_id, pg_catalog.lower(pg_catalog.btrim(code))) WHERE (code IS NOT NULL);
CREATE UNIQUE INDEX fin_bank_accounts_default_key ON public.fin_bank_accounts USING btree (tenant_id, company_id) WHERE is_default;
CREATE INDEX fin_bank_accounts_scope_name_idx ON public.fin_bank_accounts USING btree (tenant_id, company_id, name);
CREATE INDEX fin_settings_pos_cash_account_idx ON public.fin_settings USING btree (tenant_id, company_id, pos_cash_account_id) WHERE (pos_cash_account_id IS NOT NULL);
CREATE INDEX fin_settings_pos_card_account_idx ON public.fin_settings USING btree (tenant_id, company_id, pos_card_account_id) WHERE (pos_card_account_id IS NOT NULL);
CREATE INDEX fin_settings_charges_account_idx ON public.fin_settings USING btree (tenant_id, company_id, charges_account_id) WHERE (charges_account_id IS NOT NULL);
CREATE INDEX fin_settings_payment_batch_account_idx ON public.fin_settings USING btree (tenant_id, company_id, payment_batch_account_id) WHERE (payment_batch_account_id IS NOT NULL);

-- 2. Guardas -----------------------------------------------------------------------------------------

-- Categoria: chaves imutáveis, sistema travado, árvore (ciclo, profundidade, tipo), busca e updated_at.
-- SECURITY INVOKER: como dz23_app, as leituras da árvore passam pelo RLS (só a empresa da transação).
CREATE FUNCTION dz23_private.fin_category_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_parent uuid;
  v_next uuid;
  v_depth integer := 1;
  v_height integer := 1;
  v_steps integer := 0;
  v_parent_kind text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
       OR NEW.company_id IS DISTINCT FROM OLD.company_id
       OR NEW.created_at IS DISTINCT FROM OLD.created_at
       OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
      RAISE EXCEPTION 'FINANCE_SETUP_KEY_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_FINANCE_SETUP_KEY_IMMUTABLE',
        DETAIL = 'Id, empresa e dados de criação de um cadastro financeiro não mudam.';
    END IF;
    IF (OLD.system_key IS NOT NULL AND (NEW.system_key IS DISTINCT FROM OLD.system_key OR NEW.kind IS DISTINCT FROM OLD.kind
          OR NEW.dre_group IS DISTINCT FROM OLD.dre_group OR NOT NEW.active))
       OR (OLD.system_key IS NULL AND NEW.system_key IS NOT NULL AND CURRENT_USER <> 'dz23_migrator') THEN
      RAISE EXCEPTION 'FINANCE_SYSTEM_CATEGORY_LOCKED' USING ERRCODE = '23514', HINT = 'DZ23_FINANCE_SYSTEM_CATEGORY_LOCKED',
        DETAIL = 'Categoria do sistema: dá para renomear, mas não mudar tipo, grupo do DRE nem chave, nem desativar.';
    END IF;
    NEW.updated_at := pg_catalog.now();
  ELSIF NEW.system_key IS NOT NULL AND CURRENT_USER <> 'dz23_migrator' THEN
    RAISE EXCEPTION 'FINANCE_SYSTEM_CATEGORY_LOCKED' USING ERRCODE = '42501', HINT = 'DZ23_FINANCE_SYSTEM_CATEGORY_LOCKED',
      DETAIL = 'Categoria do sistema só nasce pelos padrões do financeiro.';
  END IF;

  IF TG_OP = 'INSERT' OR NEW.parent_id IS DISTINCT FROM OLD.parent_id OR NEW.kind IS DISTINCT FROM OLD.kind THEN
    -- Uma gravação de árvore por empresa de cada vez: duas mudanças simultâneas não fecham um ciclo.
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('dz23:fin_categories:' || NEW.tenant_id || ':' || NEW.company_id));
    IF NEW.parent_id IS NOT NULL THEN
      SELECT category.kind INTO v_parent_kind FROM public.fin_categories AS category
       WHERE category.tenant_id = NEW.tenant_id AND category.company_id = NEW.company_id AND category.id = NEW.parent_id;
      IF FOUND AND v_parent_kind IS DISTINCT FROM NEW.kind THEN
        RAISE EXCEPTION 'FINANCE_CATEGORY_KIND_MISMATCH' USING ERRCODE = '23514', HINT = 'DZ23_FINANCE_CATEGORY_KIND_MISMATCH',
          DETAIL = 'A categoria e a categoria-mãe precisam ser do mesmo tipo.';
      END IF;
    END IF;
    IF TG_OP = 'UPDATE' AND NEW.kind IS DISTINCT FROM OLD.kind AND EXISTS (
         SELECT 1 FROM public.fin_categories AS child
          WHERE child.tenant_id = NEW.tenant_id AND child.company_id = NEW.company_id AND child.parent_id = NEW.id AND child.kind <> NEW.kind) THEN
      RAISE EXCEPTION 'FINANCE_CATEGORY_KIND_MISMATCH' USING ERRCODE = '23514', HINT = 'DZ23_FINANCE_CATEGORY_KIND_MISMATCH',
        DETAIL = 'A categoria tem filhas do outro tipo.';
    END IF;
    -- Sobe pela árvore a partir da mãe: chegar na própria categoria é ciclo; a mãe inexistente fica para a FK.
    v_parent := NEW.parent_id;
    WHILE v_parent IS NOT NULL AND v_steps < 100 LOOP
      IF v_parent = NEW.id THEN
        RAISE EXCEPTION 'FINANCE_CATEGORY_CYCLE' USING ERRCODE = '23514', HINT = 'DZ23_FINANCE_CATEGORY_CYCLE',
          DETAIL = 'Uma categoria não pode ficar dentro dela mesma nem de uma filha.';
      END IF;
      SELECT category.parent_id INTO v_next FROM public.fin_categories AS category
       WHERE category.tenant_id = NEW.tenant_id AND category.company_id = NEW.company_id AND category.id = v_parent;
      EXIT WHEN NOT FOUND;
      v_depth := v_depth + 1;
      v_steps := v_steps + 1;
      v_parent := v_next;
    END LOOP;
    IF TG_OP = 'UPDATE' THEN
      WITH RECURSIVE subtree(id, level) AS (
        SELECT NEW.id, 1
        UNION ALL
        SELECT child.id, subtree.level + 1
          FROM public.fin_categories AS child
          JOIN subtree ON child.parent_id = subtree.id
         WHERE child.tenant_id = NEW.tenant_id AND child.company_id = NEW.company_id AND subtree.level < 10
      )
      SELECT pg_catalog.max(subtree.level) INTO v_height FROM subtree;
    END IF;
    IF v_depth + COALESCE(v_height, 1) - 1 > 3 THEN
      RAISE EXCEPTION 'FINANCE_CATEGORY_DEPTH' USING ERRCODE = '23514', HINT = 'DZ23_FINANCE_CATEGORY_DEPTH',
        DETAIL = 'As categorias vão até 3 níveis.';
    END IF;
  END IF;

  NEW.search_text := dz23_private.search_normalize(NEW.name);
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.fin_category_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_category_guard() FROM PUBLIC;

-- Centros, contas e configurações: id, empresa e criação não mudam; updated_at pelo banco.
CREATE FUNCTION dz23_private.fin_setup_row_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_new jsonb := pg_catalog.to_jsonb(NEW);
  v_old jsonb := pg_catalog.to_jsonb(OLD);
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR (v_new ->> 'id') IS DISTINCT FROM (v_old ->> 'id')
     OR (v_new ->> 'created_at') IS DISTINCT FROM (v_old ->> 'created_at')
     OR (v_new ->> 'created_by') IS DISTINCT FROM (v_old ->> 'created_by') THEN
    RAISE EXCEPTION 'FINANCE_SETUP_KEY_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_FINANCE_SETUP_KEY_IMMUTABLE',
      DETAIL = 'Id, empresa e dados de criação de um cadastro financeiro não mudam.';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.fin_setup_row_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_setup_row_guard() FROM PUBLIC;

CREATE TRIGGER trg_fin_categories_guard BEFORE INSERT OR UPDATE ON public.fin_categories FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_category_guard();
CREATE TRIGGER trg_fin_cost_centers_guard BEFORE UPDATE ON public.fin_cost_centers FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_setup_row_guard();
CREATE TRIGGER trg_fin_bank_accounts_guard BEFORE UPDATE ON public.fin_bank_accounts FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_setup_row_guard();
CREATE TRIGGER trg_fin_settings_guard BEFORE UPDATE ON public.fin_settings FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_setup_row_guard();

-- 3. RLS e privilégios -------------------------------------------------------------------------------

ALTER TABLE public.fin_categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fin_categories FORCE ROW LEVEL SECURITY;
CREATE POLICY fin_categories_app_select ON public.fin_categories FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_categories_app_insert ON public.fin_categories FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_categories_app_update ON public.fin_categories FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_categories_migrator ON public.fin_categories TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.fin_cost_centers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fin_cost_centers FORCE ROW LEVEL SECURITY;
CREATE POLICY fin_cost_centers_app_select ON public.fin_cost_centers FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_cost_centers_app_insert ON public.fin_cost_centers FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_cost_centers_app_update ON public.fin_cost_centers FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_cost_centers_migrator ON public.fin_cost_centers TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.fin_bank_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fin_bank_accounts FORCE ROW LEVEL SECURITY;
CREATE POLICY fin_bank_accounts_app_select ON public.fin_bank_accounts FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_bank_accounts_app_insert ON public.fin_bank_accounts FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_bank_accounts_app_update ON public.fin_bank_accounts FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_bank_accounts_migrator ON public.fin_bank_accounts TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.fin_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fin_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY fin_settings_app_select ON public.fin_settings FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_settings_app_insert ON public.fin_settings FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_settings_app_update ON public.fin_settings FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_settings_migrator ON public.fin_settings TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Privilégio mínimo: desfaz o ALTER DEFAULT PRIVILEGES do ambiente (que daria DELETE/TRUNCATE ao app)
-- antes do GRANT. UPDATE só nas colunas editáveis.
REVOKE ALL ON TABLE public.fin_categories FROM PUBLIC;
REVOKE ALL ON TABLE public.fin_categories FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.fin_cost_centers FROM PUBLIC;
REVOKE ALL ON TABLE public.fin_cost_centers FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.fin_bank_accounts FROM PUBLIC;
REVOKE ALL ON TABLE public.fin_bank_accounts FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.fin_settings FROM PUBLIC;
REVOKE ALL ON TABLE public.fin_settings FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.fin_categories TO dz23_app;
GRANT UPDATE (parent_id, name, kind, dre_group, active, position, updated_by) ON TABLE public.fin_categories TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.fin_cost_centers TO dz23_app;
GRANT UPDATE (name, code, active, updated_by) ON TABLE public.fin_cost_centers TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.fin_bank_accounts TO dz23_app;
GRANT UPDATE (name, kind, bank_code, branch, account_number, opening_balance_cents, opening_date, is_default, active, updated_by) ON TABLE public.fin_bank_accounts TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.fin_settings TO dz23_app;
GRANT UPDATE (default_fine_bp, default_interest_monthly_bp, pos_cash_account_id, pos_card_account_id, charges_account_id, payment_batch_account_id, updated_by) ON TABLE public.fin_settings TO dz23_app;

-- 4. Id determinístico (HKDF-SHA256) em SQL ------------------------------------------------------------

-- HMAC-SHA256 (RFC 2104) com sha256() do Postgres: chave até 64 bytes completada com zeros (maior: sha256).
CREATE FUNCTION dz23_private.f3_hmac_sha256(p_key bytea, p_message bytea) RETURNS bytea
    LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog'
    AS $hmac$
DECLARE
  v_key bytea := p_key;
  v_inner bytea;
  v_outer bytea;
  v_index integer;
BEGIN
  IF pg_catalog.length(v_key) > 64 THEN
    v_key := pg_catalog.sha256(v_key);
  END IF;
  v_key := v_key || pg_catalog.decode(pg_catalog.repeat('00', 64 - pg_catalog.length(v_key)), 'hex');
  v_inner := v_key;
  v_outer := v_key;
  FOR v_index IN 0..63 LOOP
    v_inner := pg_catalog.set_byte(v_inner, v_index, pg_catalog.get_byte(v_key, v_index) # 54);
    v_outer := pg_catalog.set_byte(v_outer, v_index, pg_catalog.get_byte(v_key, v_index) # 92);
  END LOOP;
  RETURN pg_catalog.sha256(v_outer || pg_catalog.sha256(v_inner || p_message));
END;
$hmac$;
ALTER FUNCTION dz23_private.f3_hmac_sha256(bytea, bytea) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f3_hmac_sha256(bytea, bytea) FROM PUBLIC;

-- Mesmo id de deterministicUuid (TS): material = partes (UTF-8) unidas por 0x00, salt vazio (32 zeros),
-- info = rótulo; 16 bytes de HKDF-Expand, versão 8 e variante RFC 9562.
CREATE FUNCTION dz23_private.deterministic_uuid(p_info text, p_parts text[]) RETURNS uuid
    LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog'
    AS $hkdf$
DECLARE
  v_material bytea := ''::bytea;
  v_part text;
  v_first boolean := true;
  v_prk bytea;
  v_okm bytea;
BEGIN
  IF p_info IS NULL OR p_info = '' OR pg_catalog.octet_length(p_info) > 1024 THEN
    RAISE EXCEPTION 'DETERMINISTIC_ID_INFO_INVALID' USING ERRCODE = '22023';
  END IF;
  IF p_parts IS NULL OR pg_catalog.cardinality(p_parts) = 0 OR pg_catalog.array_position(p_parts, NULL) IS NOT NULL THEN
    RAISE EXCEPTION 'DETERMINISTIC_ID_PARTS_INVALID' USING ERRCODE = '22023';
  END IF;
  FOREACH v_part IN ARRAY p_parts LOOP
    IF NOT v_first THEN
      v_material := v_material || '\x00'::bytea;
    END IF;
    v_material := v_material || pg_catalog.convert_to(v_part, 'UTF8');
    v_first := false;
  END LOOP;
  v_prk := dz23_private.f3_hmac_sha256(pg_catalog.decode(pg_catalog.repeat('00', 32), 'hex'), v_material);
  v_okm := pg_catalog.substr(dz23_private.f3_hmac_sha256(v_prk, pg_catalog.convert_to(p_info, 'UTF8') || '\x01'::bytea), 1, 16);
  v_okm := pg_catalog.set_byte(v_okm, 6, (pg_catalog.get_byte(v_okm, 6) & 15) | 128);
  v_okm := pg_catalog.set_byte(v_okm, 8, (pg_catalog.get_byte(v_okm, 8) & 63) | 128);
  RETURN pg_catalog.encode(v_okm, 'hex')::uuid;
END;
$hkdf$;
ALTER FUNCTION dz23_private.deterministic_uuid(text, text[]) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.deterministic_uuid(text, text[]) FROM PUBLIC;

-- 5. Padrões do financeiro por empresa ------------------------------------------------------------------

CREATE FUNCTION dz23_private.f3_provision_finance_defaults(p_tenant_id text, p_company_id text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $provision$
DECLARE
  v_today date := pg_catalog.timezone('America/Sao_Paulo', pg_catalog.now())::date;
BEGIN
  -- A empresa tem de existir e ser do inquilino passado. Não lê variáveis de sessão: quem chama
  -- (dz23_app) pode defini-las. A função só cria os padrões que faltam; não muda o que existe.
  IF p_tenant_id IS NULL OR p_company_id IS NULL OR p_tenant_id = '' OR p_company_id = ''
     OR NOT EXISTS (
       SELECT 1
       FROM public.companies AS company
       WHERE company.id::text = p_company_id
         AND company.tenant_id = p_tenant_id
     ) THEN
    RAISE EXCEPTION 'FINANCE_DEFAULTS_SCOPE_MISMATCH' USING ERRCODE = '42501',
      DETAIL = 'A empresa pedida não existe ou não é do inquilino informado.';
  END IF;

  -- Plano padrão: (chave, nome, tipo, grupo do DRE, chave de sistema, posição). IGUAL a default-chart.ts.
  INSERT INTO public.fin_categories (id, tenant_id, company_id, name, kind, dre_group, system_key, "position", created_by)
  SELECT dz23_private.deterministic_uuid('dz23:f3:finance-default-category:v1', ARRAY[p_tenant_id, p_company_id, chart.key]),
         p_tenant_id, p_company_id, chart.name, chart.kind, chart.dre_group, chart.system_key, chart.chart_position,
         'sistema:padroes-financeiro-f3'
  FROM (VALUES
      ('vendas_produtos', 'Vendas de produtos', 'receita', 'receita_bruta', 'vendas_produtos', 1),
      ('servicos', 'Prestação de serviços', 'receita', 'receita_bruta', 'servicos', 2),
      ('juros_recebidos', 'Juros e multas recebidos', 'receita', 'receitas_financeiras', 'juros_recebidos', 3),
      ('descontos_obtidos', 'Descontos obtidos', 'receita', 'receitas_financeiras', 'descontos_obtidos', 4),
      ('outras_receitas', 'Outras receitas', 'receita', 'outras_receitas', NULL, 5),
      ('impostos_vendas', 'Impostos sobre vendas', 'despesa', 'deducoes', NULL, 6),
      ('devolucoes', 'Devoluções e cancelamentos', 'despesa', 'deducoes', NULL, 7),
      ('descontos_concedidos', 'Descontos concedidos', 'despesa', 'despesas_financeiras', 'descontos_concedidos', 8),
      ('custo_mercadorias', 'Custo das mercadorias', 'despesa', 'custos', NULL, 9),
      ('fornecedores_insumos', 'Fornecedores e insumos', 'despesa', 'custos', NULL, 10),
      ('salarios_encargos', 'Salários e encargos', 'despesa', 'despesas_operacionais', NULL, 11),
      ('pro_labore', 'Pró-labore', 'despesa', 'despesas_operacionais', NULL, 12),
      ('aluguel', 'Aluguel', 'despesa', 'despesas_operacionais', NULL, 13),
      ('agua_luz_internet', 'Água, luz e internet', 'despesa', 'despesas_operacionais', NULL, 14),
      ('marketing', 'Marketing', 'despesa', 'despesas_operacionais', NULL, 15),
      ('comissoes', 'Comissões de vendas', 'despesa', 'despesas_operacionais', 'comissoes', 16),
      ('sistemas_assinaturas', 'Sistemas e assinaturas', 'despesa', 'despesas_operacionais', NULL, 17),
      ('tarifas', 'Tarifas bancárias', 'despesa', 'despesas_financeiras', 'tarifas', 18),
      ('juros_pagos', 'Juros e multas pagos', 'despesa', 'despesas_financeiras', 'juros_pagos', 19),
      ('irpj_csll', 'IRPJ e CSLL', 'despesa', 'impostos_sobre_lucro', NULL, 20),
      ('compra_equipamentos', 'Compra de equipamentos', 'despesa', 'investimentos', NULL, 21),
      ('retiradas', 'Retirada dos sócios', 'despesa', 'retiradas', 'retiradas', 22)
  ) AS chart(key, name, kind, dre_group, system_key, chart_position)
  ORDER BY chart.chart_position
  ON CONFLICT DO NOTHING;

  -- Conta padrão: "Caixa da empresa", saldo inicial 0, aberta hoje (Brasília). Se a empresa já tem
  -- outra conta padrão, o índice parcial recusa e nada muda.
  INSERT INTO public.fin_bank_accounts (id, tenant_id, company_id, name, kind, opening_balance_cents, opening_date, is_default, active, created_by)
  VALUES (dz23_private.deterministic_uuid('dz23:f3:finance-default-account:v1', ARRAY[p_tenant_id, p_company_id, 'caixa']),
          p_tenant_id, p_company_id, 'Caixa da empresa', 'caixa', 0, v_today, true, true, 'sistema:padroes-financeiro-f3')
  ON CONFLICT DO NOTHING;

  INSERT INTO public.fin_settings (tenant_id, company_id, updated_by)
  VALUES (p_tenant_id, p_company_id, 'sistema:padroes-financeiro-f3')
  ON CONFLICT DO NOTHING;
END;
$provision$;
ALTER FUNCTION dz23_private.f3_provision_finance_defaults(text, text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f3_provision_finance_defaults(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.f3_provision_finance_defaults(text, text) TO dz23_app;

-- Padrões para todas as empresas que já existem.
DO $f3b1_provision$
BEGIN
  PERFORM dz23_private.f3_provision_finance_defaults(company.tenant_id, company.id::text)
     FROM public.companies AS company;
END
$f3b1_provision$;

-- 6. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ---------------------------------
DO $f3b1_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_app oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_app');
  v_table text;
  v_policies text[];
  v_role text;
  v_column text;
  v_function regprocedure;
  v_name text;
  v_bad bigint;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['fin_categories', 'fin_cost_centers', 'fin_bank_accounts', 'fin_settings'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class AS c
       WHERE c.oid = ('public.' || v_table)::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F3_CADASTROS_FINANCEIROS_RLS_MISSING:%', v_table;
    END IF;
    v_policies := ARRAY[v_table || '_app_select', v_table || '_app_insert', v_table || '_app_update', v_table || '_migrator'];
    IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p
         WHERE p.polrelid = ('public.' || v_table)::pg_catalog.regclass AND p.polname = ANY (v_policies)) <> 4
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS p
                   WHERE p.polrelid = ('public.' || v_table)::pg_catalog.regclass AND NOT (p.polname = ANY (v_policies))) THEN
      RAISE EXCEPTION 'DZ23_F3_CADASTROS_FINANCEIROS_POLICY_MISSING:%', v_table;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(v_role, 'public.' || v_table, 'DELETE,TRUNCATE,REFERENCES,TRIGGER')
         OR (v_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(v_role, 'public.' || v_table, 'SELECT,INSERT,UPDATE')) THEN
        RAISE EXCEPTION 'DZ23_F3_CADASTROS_FINANCEIROS_PRIVILEGE:%:%', v_role, v_table;
      END IF;
    END LOOP;
    -- O app nunca muda id, empresa, autoria de criação, chave de sistema nem origem legada.
    FOREACH v_column IN ARRAY ARRAY['id', 'tenant_id', 'company_id', 'created_at', 'created_by', 'system_key', 'legacy_source', 'search_text', 'updated_at'] LOOP
      IF EXISTS (SELECT 1 FROM pg_catalog.pg_attribute AS a
                  WHERE a.attrelid = ('public.' || v_table)::pg_catalog.regclass AND a.attname = v_column AND NOT a.attisdropped)
         AND pg_catalog.has_column_privilege('dz23_app', 'public.' || v_table, v_column, 'UPDATE') THEN
        RAISE EXCEPTION 'DZ23_F3_CADASTROS_FINANCEIROS_PRIVILEGE:dz23_app:%.%', v_table, v_column;
      END IF;
    END LOOP;
    IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || v_table, 'SELECT')
       OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || v_table, 'INSERT')
       OR NOT pg_catalog.has_any_column_privilege('dz23_app', 'public.' || v_table, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F3_CADASTROS_FINANCEIROS_APP_ACCESS_MISSING:%', v_table;
    END IF;
  END LOOP;

  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
       WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
         AND (t.tgrelid, t.tgname) IN (
           ('public.fin_categories'::pg_catalog.regclass, 'trg_fin_categories_guard'),
           ('public.fin_cost_centers'::pg_catalog.regclass, 'trg_fin_cost_centers_guard'),
           ('public.fin_bank_accounts'::pg_catalog.regclass, 'trg_fin_bank_accounts_guard'),
           ('public.fin_settings'::pg_catalog.regclass, 'trg_fin_settings_guard'))) <> 4 THEN
    RAISE EXCEPTION 'DZ23_F3_CADASTROS_FINANCEIROS_TRIGGER_MISSING';
  END IF;

  -- Funções: dono dz23_migrator, search_path fixo e nada para PUBLIC.
  FOREACH v_function IN ARRAY ARRAY[
    'dz23_private.fin_category_guard()',
    'dz23_private.fin_setup_row_guard()',
    'dz23_private.f3_hmac_sha256(bytea, bytea)',
    'dz23_private.deterministic_uuid(text, text[])',
    'dz23_private.f3_provision_finance_defaults(text, text)'
  ]::pg_catalog.regprocedure[] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function AND p.proowner = v_migrator
         AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
      RAISE EXCEPTION 'DZ23_F3_CADASTROS_FINANCEIROS_FUNCTION_UNSAFE:%', v_function;
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function
         AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0))) THEN
      RAISE EXCEPTION 'DZ23_F3_CADASTROS_FINANCEIROS_FUNCTION_PUBLIC:%', v_function;
    END IF;
  END LOOP;
  -- Só a função de padrões é SECURITY DEFINER e só dz23_app a executa; não lê a sessão.
  IF NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc AS p
        WHERE p.oid = 'dz23_private.f3_provision_finance_defaults(text, text)'::pg_catalog.regprocedure AND p.prosecdef
          AND pg_catalog.strpos(p.prosrc, 'current_setting') = 0)
     OR EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc AS p
        WHERE p.oid IN ('dz23_private.fin_category_guard()'::pg_catalog.regprocedure, 'dz23_private.fin_setup_row_guard()'::pg_catalog.regprocedure,
                        'dz23_private.f3_hmac_sha256(bytea, bytea)'::pg_catalog.regprocedure, 'dz23_private.deterministic_uuid(text, text[])'::pg_catalog.regprocedure)
          AND p.prosecdef) THEN
    RAISE EXCEPTION 'DZ23_F3_CADASTROS_FINANCEIROS_FUNCTION_UNSAFE:security';
  END IF;
  IF EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc AS p, pg_catalog.aclexplode(p.proacl) AS acl
        WHERE p.oid = 'dz23_private.f3_provision_finance_defaults(text, text)'::pg_catalog.regprocedure
          AND acl.grantee <> v_app AND acl.grantee <> p.proowner)
     OR NOT pg_catalog.has_function_privilege('dz23_app', 'dz23_private.f3_provision_finance_defaults(text, text)', 'EXECUTE')
     OR pg_catalog.has_function_privilege('dz23_app', 'dz23_private.deterministic_uuid(text, text[])', 'EXECUTE')
     OR pg_catalog.has_function_privilege('dz23_app', 'dz23_private.f3_hmac_sha256(bytea, bytea)', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F3_CADASTROS_FINANCEIROS_FUNCTION_PRIVILEGE';
  END IF;

  -- Toda empresa com os padrões: 22 categorias do plano, a conta padrão e as configurações.
  SELECT pg_catalog.count(*) INTO v_bad
    FROM public.companies AS company
   WHERE NOT EXISTS (SELECT 1 FROM public.fin_settings AS settings
                      WHERE settings.tenant_id = company.tenant_id AND settings.company_id = company.id::text)
      OR NOT EXISTS (SELECT 1 FROM public.fin_bank_accounts AS account
                      WHERE account.tenant_id = company.tenant_id AND account.company_id = company.id::text AND account.is_default)
      OR (SELECT pg_catalog.count(*) FROM public.fin_categories AS category
           WHERE category.tenant_id = company.tenant_id AND category.company_id = company.id::text
             AND category.created_by = 'sistema:padroes-financeiro-f3') <> 22;
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'DZ23_F3_CADASTROS_FINANCEIROS_DEFAULTS_MISSING:%', v_bad;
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
    RAISE EXCEPTION 'DZ23_F3_CADASTROS_FINANCEIROS_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f3b1_check$;

SET LOCAL search_path TO DEFAULT;
