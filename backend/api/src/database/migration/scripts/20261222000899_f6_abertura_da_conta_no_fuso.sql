-- F6-FIX-ABERTURA-FUSO: o "Caixa da empresa" abre no dia da empresa, não no dia de Brasília. Migração para a frente; roda na transação do
-- motor, como dz23_migrator.
--
-- Por quê: a conta automática nascia com o dia de Brasília e a venda do caixa usa o dia do fuso da empresa. Entre meia-noite e 1h (Manaus,
-- Cuiabá) ou 2h (Acre) de Brasília, a conta ficava aberta "amanhã" para a empresa, e toda venda era recusada (DZ23_FIN_BEFORE_OPENING) até a
-- meia-noite local.
--
-- O que muda:
-- 1. dz23_private.f3_provision_finance_defaults: igual à da 20261203001600, com "hoje" no fuso da empresa.
-- 2. Trocar companies.timezone recua a abertura da conta automática que ficou depois de hoje no fuso novo (a empresa nasce em Brasília e o
--    fuso é escolhido depois). É gatilho, e não código da tela, para valer em qualquer caminho que mude o fuso, na mesma transação.
--    Só a conta criada pelo sistema, nunca alterada por pessoa (updated_by nulo) e com saldo inicial zero. A data nunca é adiantada.
--    Conta com saldo inicial fica como está: a abertura dela tem evento contábil.
-- 3. Empresas que já existem: a mesma regra, uma vez. Fora da janela da meia-noite não há linha a mudar (a abertura no futuro se resolve
--    sozinha quando o dia chega); o acerto serve a quem estiver dentro dela na hora da publicação.
--
-- lock_timeout curto: falha rápido em vez de parar o cadastro. Reversão manual: scripts/down/20261222000899_f6_abertura_da_conta_no_fuso.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f6acf_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F6_ABERTURA_FUSO_MIGRATION_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regprocedure('dz23_private.f3_provision_finance_defaults(text, text)') IS NULL
     OR pg_catalog.to_regclass('public.fin_dunning_policies') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid = pg_catalog.to_regclass('public.companies') AND attname = 'timezone' AND NOT attisdropped) THEN
    RAISE EXCEPTION 'DZ23_F6_ABERTURA_FUSO_DEPENDENCY_MISSING:%', 'f3_provision_finance_defaults (20261203001600) e companies.timezone (20261203001799)'
      USING HINT = 'Aplique as migrações anteriores.';
  END IF;
END
$f6acf_role$;

-- 1. Padrões do financeiro por empresa: a da 001600 com o dia do fuso da empresa -------------------------

CREATE OR REPLACE FUNCTION dz23_private.f3_provision_finance_defaults(p_tenant_id text, p_company_id text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $provision$
DECLARE
  v_today date;
  v_layout uuid;
  v_policy uuid;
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

  -- F6-FIX-ABERTURA-FUSO: "hoje" no fuso da empresa, como o PDV e o resto do financeiro.
  SELECT (pg_catalog.now() AT TIME ZONE company.timezone)::date INTO STRICT v_today
    FROM public.companies AS company
   WHERE company.id::text = p_company_id AND company.tenant_id = p_tenant_id;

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

  -- Conta padrão: "Caixa da empresa", saldo inicial 0, aberta hoje (fuso da empresa). Se a empresa já tem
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

  -- F3-E7: régua de cobrança padrão (IGUAL a DEFAULT_POLICY_STEPS em backend/api/src/dunning/dunning.repository.ts).
  -- Os passos só entram quando a régua acabou de nascer: rodar de novo não refaz o que a empresa mudou.
  INSERT INTO public.fin_dunning_policies (id, tenant_id, company_id, name, is_default, active, created_by)
  VALUES (dz23_private.deterministic_uuid('dz23:f3:dunning-default-policy:v1', ARRAY[p_tenant_id, p_company_id]),
          p_tenant_id, p_company_id, 'Régua padrão', true, true, 'sistema:padroes-financeiro-f3')
  ON CONFLICT DO NOTHING
  RETURNING id INTO v_policy;
  IF v_policy IS NOT NULL THEN
    -- Passos: (posição, dias em relação ao vencimento, canais, modelo).
    INSERT INTO public.fin_dunning_steps (id, tenant_id, company_id, policy_id, "position", offset_days, channels, template_key, attach_charge, created_by)
    SELECT dz23_private.deterministic_uuid('dz23:f3:dunning-default-step:v1', ARRAY[p_tenant_id, p_company_id, step.offset_days::text]),
           p_tenant_id, p_company_id, v_policy, step.step_position, step.offset_days, step.channels, step.template_key, true, 'sistema:padroes-financeiro-f3'
    FROM (VALUES
      (0, -3, ARRAY['email']::text[], 'lembrete_antes'),
      (1, 0, ARRAY['email', 'whatsapp']::text[], 'vence_hoje'),
      (2, 3, ARRAY['email', 'whatsapp']::text[], 'atraso_leve'),
      (3, 10, ARRAY['email', 'sms', 'whatsapp']::text[], 'atraso_medio'),
      (4, 30, ARRAY['email']::text[], 'atraso_final')
    ) AS step(step_position, offset_days, channels, template_key)
    ORDER BY step.step_position;
  END IF;
END;
$provision$;
ALTER FUNCTION dz23_private.f3_provision_finance_defaults(text, text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f3_provision_finance_defaults(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.f3_provision_finance_defaults(text, text) TO dz23_app;

-- 2. Troca de fuso ------------------------------------------------------------------------------------------

CREATE FUNCTION dz23_private.companies_timezone_opening_date() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $opening$
BEGIN
  UPDATE public.fin_bank_accounts AS account
     SET opening_date = (pg_catalog.now() AT TIME ZONE NEW.timezone)::date
   WHERE account.tenant_id = NEW.tenant_id
     AND account.company_id = NEW.id::text
     AND account.id = dz23_private.deterministic_uuid('dz23:f3:finance-default-account:v1', ARRAY[NEW.tenant_id, NEW.id::text, 'caixa'])
     AND account.created_by = 'sistema:padroes-financeiro-f3'
     AND account.updated_by IS NULL
     AND account.opening_balance_cents = 0
     AND account.opening_date > (pg_catalog.now() AT TIME ZONE NEW.timezone)::date;
  RETURN NULL;
END;
$opening$;
ALTER FUNCTION dz23_private.companies_timezone_opening_date() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.companies_timezone_opening_date() FROM PUBLIC;

CREATE TRIGGER trg_companies_timezone_opening_date AFTER UPDATE OF timezone ON public.companies
  FOR EACH ROW WHEN (NEW.timezone IS DISTINCT FROM OLD.timezone) EXECUTE FUNCTION dz23_private.companies_timezone_opening_date();

-- 3. Empresas que já existem --------------------------------------------------------------------------------

UPDATE public.fin_bank_accounts AS account
   SET opening_date = (pg_catalog.now() AT TIME ZONE company.timezone)::date
  FROM public.companies AS company
 WHERE company.tenant_id = account.tenant_id
   AND company.id::text = account.company_id
   AND account.id = dz23_private.deterministic_uuid('dz23:f3:finance-default-account:v1', ARRAY[account.tenant_id, account.company_id, 'caixa'])
   AND account.created_by = 'sistema:padroes-financeiro-f3'
   AND account.updated_by IS NULL
   AND account.opening_balance_cents = 0
   AND account.opening_date > (pg_catalog.now() AT TIME ZONE company.timezone)::date;

-- Conferência final (falha fechada).
DO $f6acf_check$
DECLARE
  v_migrator oid := (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'dz23_migrator');
  v_functions oid[] := ARRAY['dz23_private.f3_provision_finance_defaults(text, text)'::pg_catalog.regprocedure::oid,
    'dz23_private.companies_timezone_opening_date()'::pg_catalog.regprocedure::oid];
BEGIN
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_proc AS p
       WHERE p.oid = ANY (v_functions) AND p.prosecdef AND p.proowner = v_migrator AND p.proconfig = ARRAY['search_path=pg_catalog']) <> 2 THEN
    RAISE EXCEPTION 'DZ23_F6_ABERTURA_FUSO_FUNCTION_UNSAFE';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p, pg_catalog.aclexplode(COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))) AS grants
              WHERE p.oid = ANY (v_functions) AND grants.grantee = 0)
     OR NOT pg_catalog.has_function_privilege('dz23_app', v_functions[1], 'EXECUTE')
     OR pg_catalog.has_function_privilege('dz23_app', v_functions[2], 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F6_ABERTURA_FUSO_PRIVILEGE';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid = 'public.companies'::pg_catalog.regclass
                  AND tgname = 'trg_companies_timezone_opening_date' AND tgenabled = 'O' AND tgfoid = v_functions[2]) THEN
    RAISE EXCEPTION 'DZ23_F6_ABERTURA_FUSO_TRIGGER_MISSING';
  END IF;
END
$f6acf_check$;

SET LOCAL search_path TO DEFAULT;
