-- Desfaz a 20261203001600_f3_regua.sql (F3-E7). NÃO é aplicado pelo motor (o motor só lê os .sql da pasta
-- scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261203001600_f3_regua.sql  COMMIT;
-- Depois apague a linha 20261203001600_f3_regua.sql de schema_migrations e volte o código
-- (backend/api/src/dunning, plugins/dunning.ts, route-inventory/f3-regua.ts e as ligações no app.ts, em
-- finance-jobs.ts e na saúde das integrações).
--
-- ATENÇÃO: apaga a régua, os passos, as mensagens e os despachos de TODAS as empresas. Volta a função de
-- padrões da 000700.
-- F3-FIX5: se houver PREFERÊNCIA DE NÃO CONTATO gravada (cliente que pediu para não receber, ou que limitou os
-- canais), o down RECUSA e não apaga nada (DZ23_F3_REGUA_DOWN_HAS_PREFS): exporte antes, por exemplo
--   \copy (SELECT tenant_id, company_id, party_id, opted_out, channels, reason, opted_out_at, opted_out_via
--          FROM public.fin_party_dunning_prefs WHERE opted_out OR channels IS NOT NULL) TO 'preferencias-regua.csv' CSV HEADER
-- e, com o arquivo guardado, apague essas linhas à mão (como dz23_migrator) antes de rodar o down de novo. Voltar o
-- código da régua sem essas preferências faria mandar cobrança a quem pediu para não receber (LGPD/CDC).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3e7_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_REGUA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f3e7_down_role$;

-- F3-FIX5: recusa com preferência de não contato gravada (antes de qualquer DROP).
DO $f3e7_down_prefs$
DECLARE
  v_count bigint;
BEGIN
  PERFORM 1 FROM public.fin_party_dunning_prefs AS pr
   WHERE pr.opted_out OR pr.channels IS NOT NULL
   LIMIT 1;
  IF FOUND THEN
    SELECT pg_catalog.count(*) INTO v_count FROM public.fin_party_dunning_prefs AS pr WHERE pr.opted_out OR pr.channels IS NOT NULL;
    RAISE EXCEPTION 'DZ23_F3_REGUA_DOWN_HAS_PREFS:% preferência(s) de não contato', v_count
      USING HINT = 'Há clientes que pediram para não receber (ou limitaram os canais) da régua; exporte fin_party_dunning_prefs antes de desfazer (veja o cabeçalho deste arquivo).';
  END IF;
END
$f3e7_down_prefs$;

DROP TABLE public.fin_dunning_messages;
DROP TABLE public.fin_dunning_dispatches;
DROP TABLE public.fin_dunning_steps;
DROP TABLE public.fin_dunning_policies;
DROP TABLE public.fin_party_dunning_prefs;
DROP FUNCTION dz23_private.fin_dunning_opt_out_scope(text);
DROP FUNCTION dz23_private.fin_dunning_dispatch_guard();
DROP FUNCTION dz23_private.fin_dunning_message_guard();
DROP FUNCTION dz23_private.fin_dunning_row_guard();

-- A função de padrões volta a ser a da 000700 (sem a régua).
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

SET LOCAL search_path TO DEFAULT;
