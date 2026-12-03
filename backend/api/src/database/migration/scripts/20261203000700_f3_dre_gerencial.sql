-- F3-B7: DRE gerencial editável — modelos de DRE por empresa (fin_dre_layouts) e as linhas de cada
-- modelo (fin_dre_lines: grupos do DRE, categorias, fórmula ou título), mais o modelo padrão de toda
-- empresa. O DRE em si (competência e caixa) é calculado na hora a partir do razão (fin_ledger_entries,
-- B2/B3) pelo backend; esta migração só guarda o desenho do relatório. Migração para a frente; roda na
-- transação do motor, como dz23_migrator. Cria 2 tabelas, 3 funções de gatilho e índices; troca a
-- função de padrões da B1 por uma nova versão (o que a B1 fazia continua igual, mais o modelo padrão) e
-- a chama para toda empresa; não altera tabela existente nem apaga dado.
--
-- Proteções:
--   1. RLS ligado e forçado nas 2 tabelas; políticas <tabela>_app_select|insert|update|delete pela
--      empresa da transação (dz23.tenant_id/dz23.company_id; sem escopo, nada) e <tabela>_migrator.
--      As linhas do modelo não têm UPDATE: o editor troca a lista inteira (apaga e insere) na mesma
--      transação; por isso a linha não tem política nem privilégio de UPDATE.
--   2. FK COMPOSTA (tenant_id, company_id, layout_id) da linha para o modelo (ON DELETE CASCADE): a
--      linha é sempre do modelo da mesma empresa. As categorias citadas pela linha (category_ids, um
--      vetor, sem FK possível) são conferidas por gatilho na empresa da própria linha.
--   3. Privilégio mínimo: dz23_app com SELECT, INSERT e DELETE nas duas e UPDATE só em nome, padrão e
--      autor do modelo; sem TRUNCATE/REFERENCES/TRIGGER; os demais papéis de execução não alcançam.
--   4. Regras no banco (valem até para o dono): nome do modelo único por empresa (sem maiúsculas e sem
--      espaços nas pontas); um só modelo padrão por empresa (índice parcial) e, ao fim da transação,
--      toda empresa com modelo tem um padrão (gatilho adiado); o padrão não é apagado (só o migrador
--      limpa, para manutenção e testes); chave da linha [a-z0-9_]{1,40} e posição únicas no modelo;
--      forma por tipo (grupos → só grupos do DRE válidos; categorias → só ids; fórmula → objeto
--      {"op":"soma","terms":[{"key","sign":1|-1}]} com 1 a 50 termos; título → nada); updated_at pelo
--      banco. Fórmula circular ou com chave que não existe e categoria em duas linhas são conferidas
--      pela API antes de gravar (validateLayout, backend/api/src/finance/dre/dre-layout.ts).
--   5. dz23_private.f3_provision_finance_defaults (nova versão, mesma assinatura, mesmo dono e EXECUTE
--      só para dz23_app): tudo o que a versão da B1 criava (22 categorias, "Caixa da empresa",
--      configurações) MAIS o modelo "DRE padrão" (IGUAL a backend/api/src/finance/dre/default-layout.ts;
--      o teste estático compara), com ids por HKDF e ON CONFLICT DO NOTHING. As linhas só entram quando
--      o modelo acabou de nascer: rodar de novo não refaz o que a empresa mudou.
-- Bloco final (falha fechada): RLS, políticas, privilégios, gatilhos, funções (dono, search_path, ACL),
-- modelo padrão em toda empresa e dono (proowner) de TODA função SECURITY DEFINER dos esquemas da
-- aplicação.
--
-- lock_timeout curto: CREATE TABLE/INDEX/TRIGGER pegam trava rápida; com fila de bloqueio, falha rápido
-- em vez de parar a API. Reversão manual: scripts/down/20261203000700_f3_dre_gerencial.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3b7_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_DRE_GERENCIAL_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.fin_categories') IS NULL
     OR pg_catalog.to_regclass('public.fin_ledger_entries') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.f3_provision_finance_defaults(text, text)') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.deterministic_uuid(text, text[])') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.fin_setup_row_guard()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_DRE_GERENCIAL_DEPENDENCY_MISSING:%', 'cadastros financeiros (B1) e razão (B2)'
      USING HINT = 'As migrações até a 20261203000600 precisam estar aplicadas.';
  END IF;
END
$f3b7_role$;

-- 1. Tabelas -----------------------------------------------------------------------------------------

CREATE TABLE public.fin_dre_layouts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    name text NOT NULL,
    is_default boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT fin_dre_layouts_pkey PRIMARY KEY (id),
    CONSTRAINT fin_dre_layouts_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fin_dre_layouts_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_dre_layouts_name_check CHECK (pg_catalog.btrim(name) <> '' AND pg_catalog.char_length(name) <= 120),
    CONSTRAINT fin_dre_layouts_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200 AND pg_catalog.char_length(COALESCE(updated_by, '')) <= 200)
);

CREATE TABLE public.fin_dre_lines (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    layout_id uuid NOT NULL,
    "position" integer NOT NULL,
    key text NOT NULL,
    label text NOT NULL,
    kind text NOT NULL,
    dre_groups text[],
    category_ids uuid[],
    formula jsonb,
    show_percent boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT fin_dre_lines_pkey PRIMARY KEY (id),
    CONSTRAINT fin_dre_lines_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT fin_dre_lines_layout_fkey FOREIGN KEY (tenant_id, company_id, layout_id) REFERENCES public.fin_dre_layouts(tenant_id, company_id, id) ON DELETE CASCADE,
    CONSTRAINT fin_dre_lines_layout_key_key UNIQUE (layout_id, key),
    CONSTRAINT fin_dre_lines_layout_position_key UNIQUE (layout_id, "position"),
    CONSTRAINT fin_dre_lines_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT fin_dre_lines_position_check CHECK ("position" BETWEEN 0 AND 99),
    CONSTRAINT fin_dre_lines_key_check CHECK (key ~ '^[a-z0-9_]{1,40}$'::text),
    CONSTRAINT fin_dre_lines_label_check CHECK (pg_catalog.btrim(label) <> '' AND pg_catalog.char_length(label) <= 120),
    CONSTRAINT fin_dre_lines_kind_check CHECK (kind = ANY (ARRAY['grupos'::text, 'categorias'::text, 'formula'::text, 'titulo'::text])),
    CONSTRAINT fin_dre_lines_shape_check CHECK (
      (kind = 'grupos' AND dre_groups IS NOT NULL AND category_ids IS NULL AND formula IS NULL
        AND pg_catalog.cardinality(dre_groups) BETWEEN 1 AND 11 AND pg_catalog.array_position(dre_groups, NULL) IS NULL
        AND dre_groups <@ ARRAY['receita_bruta'::text, 'deducoes'::text, 'custos'::text, 'despesas_operacionais'::text, 'receitas_financeiras'::text, 'despesas_financeiras'::text, 'outras_receitas'::text, 'outras_despesas'::text, 'impostos_sobre_lucro'::text, 'investimentos'::text, 'retiradas'::text])
      OR (kind = 'categorias' AND category_ids IS NOT NULL AND dre_groups IS NULL AND formula IS NULL
        AND pg_catalog.cardinality(category_ids) BETWEEN 1 AND 200 AND pg_catalog.array_position(category_ids, NULL) IS NULL)
      OR (kind = 'formula' AND formula IS NOT NULL AND dre_groups IS NULL AND category_ids IS NULL
        AND pg_catalog.jsonb_typeof(formula) = 'object' AND (formula ->> 'op') = 'soma' AND pg_catalog.jsonb_typeof(formula -> 'terms') = 'array'
        AND pg_catalog.jsonb_array_length(formula -> 'terms') BETWEEN 1 AND 50)
      OR (kind = 'titulo' AND dre_groups IS NULL AND category_ids IS NULL AND formula IS NULL)),
    CONSTRAINT fin_dre_lines_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200 AND pg_catalog.char_length(COALESCE(updated_by, '')) <= 200)
);

CREATE UNIQUE INDEX fin_dre_layouts_default_key ON public.fin_dre_layouts USING btree (tenant_id, company_id) WHERE is_default;
CREATE UNIQUE INDEX fin_dre_layouts_name_key ON public.fin_dre_layouts USING btree (tenant_id, company_id, pg_catalog.lower(pg_catalog.btrim(name)));
CREATE INDEX fin_dre_lines_scope_layout_idx ON public.fin_dre_lines USING btree (tenant_id, company_id, layout_id, "position");

-- 2. Gatilhos -----------------------------------------------------------------------------------------

-- Modelo: id, empresa e criação não mudam (updated_at pelo banco); o padrão não é apagado.
CREATE FUNCTION dz23_private.fin_dre_layout_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF TG_OP = 'DELETE' THEN
    -- Só o migrador (manutenção, limpeza de teste) apaga o padrão; a API marca outro como padrão antes.
    IF OLD.is_default AND CURRENT_USER <> 'dz23_migrator' THEN
      RAISE EXCEPTION 'DRE_LAYOUT_DEFAULT_LOCKED' USING ERRCODE = '23514', HINT = 'DZ23_DRE_LAYOUT_DEFAULT_LOCKED',
        DETAIL = 'O modelo padrão de DRE não é apagado; marque outro como padrão antes.';
    END IF;
    RETURN OLD;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'FINANCE_SETUP_KEY_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_FINANCE_SETUP_KEY_IMMUTABLE',
      DETAIL = 'Id, empresa e dados de criação de um modelo de DRE não mudam.';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.fin_dre_layout_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_dre_layout_guard() FROM PUBLIC;

-- Fim da transação: empresa com modelo tem um padrão (troca de padrão = desmarcar um e marcar outro).
CREATE FUNCTION dz23_private.fin_dre_default_check() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $check$
BEGIN
  -- A linha NEW existe (gatilho AFTER INSERT/UPDATE): basta conferir que há um padrão na empresa.
  -- (PERFORM + FOUND, sem "IF EXISTS (SELECT 1 FROM tabela)": a guarda da F0 reserva esse formato para
  -- travas de migração com LOCK.)
  PERFORM 1 FROM public.fin_dre_layouts AS layout
   WHERE layout.tenant_id = NEW.tenant_id AND layout.company_id = NEW.company_id AND layout.is_default;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'DRE_LAYOUT_DEFAULT_REQUIRED' USING ERRCODE = '23514', HINT = 'DZ23_DRE_LAYOUT_DEFAULT_REQUIRED',
      DETAIL = 'A empresa precisa de um modelo de DRE padrão.';
  END IF;
  RETURN NULL;
END;
$check$;
ALTER FUNCTION dz23_private.fin_dre_default_check() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_dre_default_check() FROM PUBLIC;

-- Linha: categorias da MESMA empresa (com RLS, o app só enxerga as suas) e termos da fórmula bem formados.
CREATE FUNCTION dz23_private.fin_dre_line_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
       OR NEW.company_id IS DISTINCT FROM OLD.company_id
       OR NEW.created_at IS DISTINCT FROM OLD.created_at
       OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
      RAISE EXCEPTION 'FINANCE_SETUP_KEY_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_FINANCE_SETUP_KEY_IMMUTABLE',
        DETAIL = 'Id, empresa e dados de criação de uma linha de DRE não mudam.';
    END IF;
    NEW.updated_at := pg_catalog.now();
  END IF;
  IF NEW.category_ids IS NOT NULL AND EXISTS (
       SELECT 1 FROM pg_catalog.unnest(NEW.category_ids) AS wanted(id)
        WHERE NOT EXISTS (SELECT 1 FROM public.fin_categories AS category
                           WHERE category.tenant_id = NEW.tenant_id AND category.company_id = NEW.company_id AND category.id = wanted.id)) THEN
    RAISE EXCEPTION 'DRE_LAYOUT_CATEGORY_UNKNOWN' USING ERRCODE = '23503', HINT = 'DZ23_DRE_LAYOUT_CATEGORY_UNKNOWN',
      DETAIL = 'Uma das categorias da linha não existe nesta empresa.';
  END IF;
  IF NEW.formula IS NOT NULL AND (
       pg_catalog.jsonb_typeof(NEW.formula -> 'terms') IS DISTINCT FROM 'array'
       OR EXISTS (
         SELECT 1 FROM pg_catalog.jsonb_array_elements(NEW.formula -> 'terms') AS term(value)
          WHERE pg_catalog.jsonb_typeof(term.value) <> 'object'
             OR pg_catalog.jsonb_typeof(term.value -> 'key') IS DISTINCT FROM 'string'
             OR NOT ((term.value ->> 'key') ~ '^[a-z0-9_]{1,40}$')
             OR NOT ((term.value -> 'sign') = ANY (ARRAY['1'::jsonb, '-1'::jsonb])))) THEN
    RAISE EXCEPTION 'DRE_LAYOUT_FORMULA_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_DRE_LAYOUT_FORMULA_INVALID',
      DETAIL = 'Cada termo da fórmula é {"key": chave da linha, "sign": 1 ou -1}.';
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.fin_dre_line_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.fin_dre_line_guard() FROM PUBLIC;

CREATE TRIGGER trg_fin_dre_layouts_guard BEFORE UPDATE OR DELETE ON public.fin_dre_layouts FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_dre_layout_guard();
CREATE CONSTRAINT TRIGGER trg_fin_dre_layouts_default_check AFTER INSERT OR UPDATE ON public.fin_dre_layouts DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_dre_default_check();
CREATE TRIGGER trg_fin_dre_lines_guard BEFORE INSERT OR UPDATE ON public.fin_dre_lines FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_dre_line_guard();

-- 3. RLS e privilégios -------------------------------------------------------------------------------

ALTER TABLE public.fin_dre_layouts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fin_dre_layouts FORCE ROW LEVEL SECURITY;
CREATE POLICY fin_dre_layouts_app_select ON public.fin_dre_layouts FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_dre_layouts_app_insert ON public.fin_dre_layouts FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_dre_layouts_app_update ON public.fin_dre_layouts FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_dre_layouts_app_delete ON public.fin_dre_layouts FOR DELETE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_dre_layouts_migrator ON public.fin_dre_layouts TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.fin_dre_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fin_dre_lines FORCE ROW LEVEL SECURITY;
CREATE POLICY fin_dre_lines_app_select ON public.fin_dre_lines FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_dre_lines_app_insert ON public.fin_dre_lines FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_dre_lines_app_delete ON public.fin_dre_lines FOR DELETE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY fin_dre_lines_migrator ON public.fin_dre_lines TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Privilégio mínimo: desfaz o ALTER DEFAULT PRIVILEGES do ambiente (que daria UPDATE/TRUNCATE ao app)
-- antes do GRANT. Modelo: UPDATE só em nome, padrão e autor. Linha: sem UPDATE (troca por inteiro).
REVOKE ALL ON TABLE public.fin_dre_layouts FROM PUBLIC;
REVOKE ALL ON TABLE public.fin_dre_layouts FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.fin_dre_lines FROM PUBLIC;
REVOKE ALL ON TABLE public.fin_dre_lines FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT, DELETE ON TABLE public.fin_dre_layouts TO dz23_app;
GRANT UPDATE (name, is_default, updated_by) ON TABLE public.fin_dre_layouts TO dz23_app;
GRANT SELECT, INSERT, DELETE ON TABLE public.fin_dre_lines TO dz23_app;

-- 4. Padrões do financeiro por empresa: nova versão (B1 + modelo de DRE padrão) ----------------------

CREATE OR REPLACE FUNCTION dz23_private.f3_provision_finance_defaults(p_tenant_id text, p_company_id text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $provision$
DECLARE
  v_today date := pg_catalog.timezone('America/Sao_Paulo', pg_catalog.now())::date;
  v_layout uuid;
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

  -- F3-B7: modelo "DRE padrão" (IGUAL a backend/api/src/finance/dre/default-layout.ts). As linhas só entram
  -- quando o modelo acabou de nascer: rodar de novo não refaz o que a empresa mudou no modelo.
  INSERT INTO public.fin_dre_layouts (id, tenant_id, company_id, name, is_default, created_by)
  VALUES (dz23_private.deterministic_uuid('dz23:f3:dre-default-layout:v1', ARRAY[p_tenant_id, p_company_id]),
          p_tenant_id, p_company_id, 'DRE padrão', true, 'sistema:padroes-financeiro-f3')
  ON CONFLICT DO NOTHING
  RETURNING id INTO v_layout;
  IF v_layout IS NOT NULL THEN
    -- Linhas: (posição, chave, rótulo, tipo, grupos do DRE, fórmula, mostra percentual).
    INSERT INTO public.fin_dre_lines (id, tenant_id, company_id, layout_id, "position", key, label, kind, dre_groups, formula, show_percent, created_by)
    SELECT dz23_private.deterministic_uuid('dz23:f3:dre-default-line:v1', ARRAY[p_tenant_id, p_company_id, line.key]),
           p_tenant_id, p_company_id, v_layout, line.line_position, line.key, line.label, line.kind, line.dre_groups, line.formula,
           line.show_percent, 'sistema:padroes-financeiro-f3'
    FROM (VALUES
      (0, 'receita_bruta', 'Receita bruta', 'grupos', ARRAY['receita_bruta']::text[], NULL::jsonb, true),
      (1, 'deducoes', '(−) Deduções', 'grupos', ARRAY['deducoes']::text[], NULL::jsonb, true),
      (2, 'receita_liquida', '= Receita líquida', 'formula', NULL::text[], '{"op": "soma", "terms": [{"key": "receita_bruta", "sign": 1}, {"key": "deducoes", "sign": 1}]}'::jsonb, true),
      (3, 'custos', '(−) Custos', 'grupos', ARRAY['custos']::text[], NULL::jsonb, true),
      (4, 'lucro_bruto', '= Lucro bruto', 'formula', NULL::text[], '{"op": "soma", "terms": [{"key": "receita_liquida", "sign": 1}, {"key": "custos", "sign": 1}]}'::jsonb, true),
      (5, 'despesas_operacionais', '(−) Despesas operacionais', 'grupos', ARRAY['despesas_operacionais']::text[], NULL::jsonb, true),
      (6, 'receitas_financeiras', '(+) Receitas financeiras', 'grupos', ARRAY['receitas_financeiras']::text[], NULL::jsonb, true),
      (7, 'despesas_financeiras', '(−) Despesas financeiras', 'grupos', ARRAY['despesas_financeiras']::text[], NULL::jsonb, true),
      (8, 'outras_receitas_despesas', '(+/−) Outras receitas e despesas', 'grupos', ARRAY['outras_receitas', 'outras_despesas']::text[], NULL::jsonb, true),
      (9, 'resultado_antes_ir', '= Resultado antes do IR', 'formula', NULL::text[], '{"op": "soma", "terms": [{"key": "lucro_bruto", "sign": 1}, {"key": "despesas_operacionais", "sign": 1}, {"key": "receitas_financeiras", "sign": 1}, {"key": "despesas_financeiras", "sign": 1}, {"key": "outras_receitas_despesas", "sign": 1}]}'::jsonb, true),
      (10, 'impostos_sobre_lucro', '(−) IRPJ e CSLL', 'grupos', ARRAY['impostos_sobre_lucro']::text[], NULL::jsonb, true),
      (11, 'lucro_liquido', '= Lucro líquido', 'formula', NULL::text[], '{"op": "soma", "terms": [{"key": "resultado_antes_ir", "sign": 1}, {"key": "impostos_sobre_lucro", "sign": 1}]}'::jsonb, true),
      (12, 'fora_do_resultado', 'Fora do resultado', 'titulo', NULL::text[], NULL::jsonb, false),
      (13, 'investimentos', 'Investimentos', 'grupos', ARRAY['investimentos']::text[], NULL::jsonb, false),
      (14, 'retiradas', 'Retiradas', 'grupos', ARRAY['retiradas']::text[], NULL::jsonb, false)
    ) AS line(line_position, key, label, kind, dre_groups, formula, show_percent)
    ORDER BY line.line_position;
  END IF;
END;
$provision$;
ALTER FUNCTION dz23_private.f3_provision_finance_defaults(text, text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f3_provision_finance_defaults(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.f3_provision_finance_defaults(text, text) TO dz23_app;

-- Modelo padrão para todas as empresas que já existem (o resto da B1 já está lá e não muda).
DO $f3b7_provision$
BEGIN
  PERFORM dz23_private.f3_provision_finance_defaults(company.tenant_id, company.id::text)
     FROM public.companies AS company;
END
$f3b7_provision$;

-- 5. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ---------------------------------
DO $f3b7_check$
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
  FOREACH v_table IN ARRAY ARRAY['fin_dre_layouts', 'fin_dre_lines'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class AS c
       WHERE c.oid = ('public.' || v_table)::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F3_DRE_GERENCIAL_RLS_MISSING:%', v_table;
    END IF;
    v_policies := CASE v_table
      WHEN 'fin_dre_layouts' THEN ARRAY[v_table || '_app_select', v_table || '_app_insert', v_table || '_app_update', v_table || '_app_delete', v_table || '_migrator']
      ELSE ARRAY[v_table || '_app_select', v_table || '_app_insert', v_table || '_app_delete', v_table || '_migrator'] END;
    IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p
         WHERE p.polrelid = ('public.' || v_table)::pg_catalog.regclass AND p.polname = ANY (v_policies)) <> pg_catalog.cardinality(v_policies)
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS p
                   WHERE p.polrelid = ('public.' || v_table)::pg_catalog.regclass AND NOT (p.polname = ANY (v_policies))) THEN
      RAISE EXCEPTION 'DZ23_F3_DRE_GERENCIAL_POLICY_MISSING:%', v_table;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(v_role, 'public.' || v_table, 'TRUNCATE,REFERENCES,TRIGGER')
         OR (v_role <> 'dz23_app' AND (pg_catalog.has_any_column_privilege(v_role, 'public.' || v_table, 'SELECT,INSERT,UPDATE')
                                      OR pg_catalog.has_table_privilege(v_role, 'public.' || v_table, 'DELETE'))) THEN
        RAISE EXCEPTION 'DZ23_F3_DRE_GERENCIAL_PRIVILEGE:%:%', v_role, v_table;
      END IF;
    END LOOP;
    IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || v_table, 'SELECT')
       OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || v_table, 'INSERT')
       OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || v_table, 'DELETE') THEN
      RAISE EXCEPTION 'DZ23_F3_DRE_GERENCIAL_PRIVILEGE:dz23_app:%:faltando', v_table;
    END IF;
  END LOOP;
  -- Linha: nenhum UPDATE para o app. Modelo: UPDATE só em nome, padrão e autor.
  IF pg_catalog.has_any_column_privilege('dz23_app', 'public.fin_dre_lines', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F3_DRE_GERENCIAL_PRIVILEGE:dz23_app:fin_dre_lines:update';
  END IF;
  FOREACH v_column IN ARRAY ARRAY['id', 'tenant_id', 'company_id', 'created_at', 'created_by', 'updated_at'] LOOP
    IF pg_catalog.has_column_privilege('dz23_app', 'public.fin_dre_layouts', v_column, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F3_DRE_GERENCIAL_PRIVILEGE:dz23_app:fin_dre_layouts.%', v_column;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_column_privilege('dz23_app', 'public.fin_dre_layouts', 'is_default', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F3_DRE_GERENCIAL_PRIVILEGE:dz23_app:fin_dre_layouts:faltando';
  END IF;

  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
       WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
         AND (t.tgrelid, t.tgname) IN (
           ('public.fin_dre_layouts'::pg_catalog.regclass, 'trg_fin_dre_layouts_guard'),
           ('public.fin_dre_layouts'::pg_catalog.regclass, 'trg_fin_dre_layouts_default_check'),
           ('public.fin_dre_lines'::pg_catalog.regclass, 'trg_fin_dre_lines_guard'))) <> 3 THEN
    RAISE EXCEPTION 'DZ23_F3_DRE_GERENCIAL_TRIGGER_MISSING';
  END IF;

  -- Funções: dono dz23_migrator, search_path fixo e nada para PUBLIC; só a de padrões é SECURITY DEFINER.
  FOREACH v_function IN ARRAY ARRAY[
    'dz23_private.fin_dre_layout_guard()',
    'dz23_private.fin_dre_default_check()',
    'dz23_private.fin_dre_line_guard()',
    'dz23_private.f3_provision_finance_defaults(text, text)'
  ]::pg_catalog.regprocedure[] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function AND p.proowner = v_migrator
         AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
      RAISE EXCEPTION 'DZ23_F3_DRE_GERENCIAL_FUNCTION_UNSAFE:%', v_function;
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function
         AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0))) THEN
      RAISE EXCEPTION 'DZ23_F3_DRE_GERENCIAL_FUNCTION_PUBLIC:%', v_function;
    END IF;
  END LOOP;
  IF NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc AS p
        WHERE p.oid = 'dz23_private.f3_provision_finance_defaults(text, text)'::pg_catalog.regprocedure AND p.prosecdef
          AND pg_catalog.strpos(p.prosrc, 'current_setting') = 0
          AND pg_catalog.strpos(p.prosrc, 'fin_dre_layouts') > 0)
     OR EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc AS p
        WHERE p.oid IN ('dz23_private.fin_dre_layout_guard()'::pg_catalog.regprocedure, 'dz23_private.fin_dre_default_check()'::pg_catalog.regprocedure,
                        'dz23_private.fin_dre_line_guard()'::pg_catalog.regprocedure)
          AND p.prosecdef) THEN
    RAISE EXCEPTION 'DZ23_F3_DRE_GERENCIAL_FUNCTION_UNSAFE:security';
  END IF;
  IF EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc AS p, pg_catalog.aclexplode(p.proacl) AS acl
        WHERE p.oid = 'dz23_private.f3_provision_finance_defaults(text, text)'::pg_catalog.regprocedure
          AND acl.grantee <> v_app AND acl.grantee <> p.proowner)
     OR NOT pg_catalog.has_function_privilege('dz23_app', 'dz23_private.f3_provision_finance_defaults(text, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F3_DRE_GERENCIAL_FUNCTION_PRIVILEGE';
  END IF;

  -- Toda empresa com um modelo padrão de DRE.
  SELECT pg_catalog.count(*) INTO v_bad
    FROM public.companies AS company
   WHERE NOT EXISTS (SELECT 1 FROM public.fin_dre_layouts AS layout
                      WHERE layout.tenant_id = company.tenant_id AND layout.company_id = company.id::text AND layout.is_default);
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'DZ23_F3_DRE_GERENCIAL_DEFAULTS_MISSING:%', v_bad;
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
    RAISE EXCEPTION 'DZ23_F3_DRE_GERENCIAL_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f3b7_check$;

SET LOCAL search_path TO DEFAULT;
