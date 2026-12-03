-- F3-C3: cópia do financeiro antigo (workspace_records: finance, finance-categories,
-- finance-cost-centers) para o razão da F3, com o MESMO id na parcela, sem apagar nada. Migração para
-- a frente; roda na transação do motor, como dz23_migrator. Cria 5 funções e grava dados; não cria
-- tabela nem muda privilégio de tabela.
--
-- Função de entrada: dz23_private.f3_sync_legacy_finance(p_tenant_id, p_company_id) RETURNS jsonb
-- (SECURITY DEFINER, dono dz23_migrator, search_path fixo, EXECUTE só para dz23_migrator). Copia UMA
-- empresa e devolve { counts, notMigrated, warnings }. Esta migração a chama para toda empresa com
-- registro antigo do financeiro e grava o retorno em public.legacy_migration_reports
-- (migration = '20261203001000'); a C5 chama de novo antes do corte, para trazer o que mudou.
--
-- Mapeamento (campo antigo → campo novo: backend/api/src/finance/legacy/legacy-finance-mapping.md):
--   finance-categories   → fin_categories com o MESMO id; tipo pelo uso (só a pagar → despesa; só a
--                          receber → receita; nos dois ou em nenhum → uma por direção: receita com o id
--                          antigo, despesa "<nome> (despesa)" com id HKDF e aviso); grupo do DRE despesas_operacionais ou
--                          receita_bruta; nome que já existe ganha " (importada)" e aviso.
--   finance-cost-centers → fin_cost_centers com o MESMO id (os escopos dos perfis continuam valendo).
--   bankAccountId citado → fin_bank_accounts "Conta importada (…últimos 4)" com o mesmo id se for uuid
--                          (senão HKDF e aviso), abertura = menor data de pagamento, saldo inicial 0 e
--                          aviso para conferir o saldo inicial.
--   finance              → fin_documents (id HKDF) + fin_installments com o MESMO id do registro; títulos
--                          da mesma origem (parcelas da mesma venda, mesmo pagamento de comissão, mesma
--                          forma de pagamento do PDV) viram UM título com as parcelas — o índice único
--                          de origem do razão e os vínculos da C1/C2 exigem isso. Direção: pagar/out ou
--                          recordType payable → pagar; resto → receber. Valor de amountCents ou amount
--                          (reais → centavos); vencimento de dueAt/dueDate (instante → dia em Brasília);
--                          competência de competenceDate ou do vencimento; pessoa de partyId (ou
--                          customerId/clientId do formato da ferramenta de agente) da própria empresa;
--                          origem preservada (venda, comissao, pdv, contrato; originRef de
--                          saleId/payoutId/contractId), senão 'migracao'; dono de data.ownerId ou
--                          created_by. Pago → baixa source 'migracao' (source_ref = id antigo) em paidAt
--                          (ou updated_at, com aviso) do paidAmount ou do total; pago em parte → baixa do
--                          pago; cancelado ou excluído sem pagamento → parcela cancelada.
--   Razão: competência do título (+/−), cancelamento (−) e caixa da baixa, com os MESMOS ids que o
--   TypeScript daria (dz23:fin-entry:v1, ledger-postings.ts). Multa e juros do título migrado: 0 (o
--   financeiro antigo não cobrava; a régua não inventa encargo em título antigo).
--   Vínculos: sales_receivable_links, commission_payouts e pos_finance_ledger_entries ganham
--   fin_installment_id onde o id antigo existe (o gatilho de cada tabela confere a origem).
--   Não migrado (motivo em português): valor ausente, zero, negativo ou não numérico; vencimento ausente
--   ou inválido; excluído ou cancelado com pagamento (inconsistente); categoria de sistema faltando; id já
--   usado no razão. Avisos ("Migrado, confira: …") vão para a mesma lista.
--
-- Idempotência: documento, baixa, linhas do razão e categorias derivadas com id por HKDF
-- (dz23_private.deterministic_uuid, da B1) e ON CONFLICT (id) DO NOTHING; parcela já migrada conta
-- como "sem mudança". Rodar duas vezes não duplica nem altera; as contagens devolvidas são o total
-- migrado da empresa (iguais nas duas execuções). O registro antigo nunca é apagado: ganha
-- data.__migratedTo ('fin_installments', 'fin_categories' ou 'fin_cost_centers'). Cada título roda num
-- bloco próprio: erro de banco vira 'erro_banco' na lista e a migração inteira é desfeita no fim.
-- Auditoria: um evento 'finance.legacy.migrate' por empresa na audit_trail, na mesma transação, quando a
-- cópia gravou algo.
--
-- O gatilho de atividade (trg_workspace_activity) fica desligado só durante a cópia (a marca não é
-- edição de usuário), como na F2 (001800 e 003200).
-- lock_timeout curto: CREATE FUNCTION e ALTER TABLE ... DISABLE TRIGGER pegam trava rápida.
-- Reversão manual: scripts/down/20261203001000_f3_migra_financeiro_legado.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3c3_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_MIGRA_FINANCEIRO_LEGADO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.workspace_records', 'public.fin_categories', 'public.fin_cost_centers', 'public.fin_bank_accounts',
    'public.fin_settings', 'public.fin_documents', 'public.fin_allocations', 'public.fin_installments', 'public.fin_settlements', 'public.fin_ledger_entries',
    'public.legacy_migration_reports', 'public.sales_receivable_links', 'public.commission_payouts', 'public.pos_finance_ledger_entries', 'public.audit_trail',
    'public.parties', 'public.companies'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F3_MIGRA_FINANCEIRO_LEGADO_DEPENDENCY_MISSING:%', dependency
        USING HINT = 'As migrações até a 20261203000900 precisam estar aplicadas.';
    END IF;
  END LOOP;
  IF pg_catalog.to_regprocedure('dz23_private.deterministic_uuid(text, text[])') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.f3_provision_finance_defaults(text, text)') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.f2_e3_decimal(jsonb)') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.f2_e3_text(jsonb, integer)') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.f2_e3_uuid(text)') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_MIGRA_FINANCEIRO_LEGADO_DEPENDENCY_MISSING:%', 'funções de apoio (B1 e F2-E3)';
  END IF;
  IF pg_catalog.to_regclass('public.fin_documents') IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute AS a
                      WHERE a.attrelid = 'public.commission_payouts'::pg_catalog.regclass AND a.attname = 'fin_installment_id' AND NOT a.attisdropped) THEN
    RAISE EXCEPTION 'DZ23_F3_MIGRA_FINANCEIRO_LEGADO_DEPENDENCY_MISSING:%', 'commission_payouts.fin_installment_id (C2, 000900)';
  END IF;
END
$f3c3_role$;

-- ------------------------------------------------------------------------------------------------
-- 1. Conversões do JSON antigo (nunca falham: valor estranho vira NULL).
-- ------------------------------------------------------------------------------------------------

-- Dia de um valor antigo: 'AAAA-MM-DD' como está; 'AAAA-MM' → dia 1; instante ISO → dia em Brasília
-- (mesma regra de dueDateOf em sales-receivables.adapter.ts). Inválido → NULL.
CREATE FUNCTION dz23_private.f3_c3_date(value jsonb) RETURNS date
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog'
    AS $date$
DECLARE
  raw text := CASE WHEN pg_catalog.jsonb_typeof(value) = 'string' THEN pg_catalog.btrim(value #>> '{}') END;
BEGIN
  IF raw IS NULL OR raw = '' THEN
    RETURN NULL;
  END IF;
  IF raw ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN
    RETURN raw::date;
  END IF;
  IF raw ~ '^[0-9]{4}-[0-9]{2}$' THEN
    RETURN (raw || '-01')::date;
  END IF;
  IF raw ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ]' THEN
    RETURN pg_catalog.timezone('America/Sao_Paulo', raw::timestamp with time zone)::date;
  END IF;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END;
$date$;
ALTER FUNCTION dz23_private.f3_c3_date(jsonb) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f3_c3_date(jsonb) FROM PUBLIC;

-- Centavos de um valor em reais (número JSON ou texto "1234,56"/"1234.56"), arredondado a 2 casas.
-- Não numérico → NULL (zero e negativo voltam como estão: quem chama decide o motivo).
CREATE FUNCTION dz23_private.f3_c3_cents(value jsonb) RETURNS bigint
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog'
    AS $cents$
  SELECT CASE WHEN d.amount IS NULL OR pg_catalog.abs(d.amount) > 90071992547409.91 THEN NULL ELSE pg_catalog.round(d.amount * 100)::bigint END
    FROM (SELECT dz23_private.f2_e3_decimal(value) AS amount) AS d
$cents$;
ALTER FUNCTION dz23_private.f3_c3_cents(jsonb) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f3_c3_cents(jsonb) FROM PUBLIC;

-- Forma de pagamento antiga → uma das 22 do razão (as do PDV pelo mesmo mapa da C2); outra → NULL.
CREATE FUNCTION dz23_private.f3_c3_method(value text) RETURNS text
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog'
    AS $method$
  SELECT CASE
    WHEN m.v IN ('dinheiro', 'pix', 'pix_automatico', 'boleto', 'boleto_pix', 'cartao_credito', 'cartao_debito', 'link_cartao', 'transferencia', 'ted',
                 'debito_automatico', 'cheque', 'deposito', 'carteira_digital', 'credito_loja', 'vale_alimentacao', 'vale_refeicao', 'vale_presente',
                 'cashback', 'permuta', 'a_combinar', 'outro') THEN m.v
    WHEN m.v = 'debito' THEN 'cartao_debito'
    WHEN m.v = 'credito' THEN 'cartao_credito'
    WHEN m.v = 'vale' THEN 'vale_alimentacao'
    WHEN m.v = 'voucher' THEN 'vale_presente'
    WHEN m.v IN ('fiado', 'crediario') THEN 'credito_loja'
    WHEN m.v = 'link' THEN 'link_cartao'
  END
    FROM (SELECT pg_catalog.lower(pg_catalog.btrim(value)) AS v) AS m
$method$;
ALTER FUNCTION dz23_private.f3_c3_method(text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f3_c3_method(text) FROM PUBLIC;

-- ------------------------------------------------------------------------------------------------
-- 2. Categoria da migração: cria (se faltar) com o id pedido; nome que já existe na mesma mãe ganha
--    " (importada)" ou " (importada N)". Devolve {id, created, renamed}; id NULL se o id está em uso por
--    outra empresa ou com outro tipo (quem chama trata). Chamada só por f3_sync_legacy_finance.
-- ------------------------------------------------------------------------------------------------
CREATE FUNCTION dz23_private.f3_c3_category(p_tenant_id text, p_company_id text, p_id uuid, p_name text, p_kind text, p_parent uuid, p_actor text) RETURNS jsonb
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $category$
DECLARE
  v_row record;
  v_base text := pg_catalog.left(COALESCE(NULLIF(pg_catalog.btrim(p_name), ''), 'Sem nome'), 100);
  v_name text;
  v_try integer := 0;
BEGIN
  SELECT c.tenant_id, c.company_id, c.kind INTO v_row FROM public.fin_categories AS c WHERE c.id = p_id;
  IF FOUND THEN
    IF v_row.tenant_id = p_tenant_id AND v_row.company_id = p_company_id AND v_row.kind = p_kind THEN
      RETURN pg_catalog.jsonb_build_object('id', p_id, 'created', false, 'renamed', false);
    END IF;
    RETURN pg_catalog.jsonb_build_object('id', NULL, 'created', false, 'renamed', false);
  END IF;
  v_name := v_base;
  LOOP
    PERFORM 1 FROM public.fin_categories AS c
     WHERE c.tenant_id = p_tenant_id AND c.company_id = p_company_id AND c.parent_id IS NOT DISTINCT FROM p_parent
       AND pg_catalog.lower(pg_catalog.btrim(c.name)) = pg_catalog.lower(pg_catalog.btrim(v_name));
    EXIT WHEN NOT FOUND;
    v_try := v_try + 1;
    v_name := v_base || CASE WHEN v_try = 1 THEN ' (importada)' ELSE ' (importada ' || v_try || ')' END;
  END LOOP;
  INSERT INTO public.fin_categories (id, tenant_id, company_id, parent_id, name, kind, dre_group, "position", legacy_source, created_by)
  VALUES (p_id, p_tenant_id, p_company_id, p_parent, v_name, p_kind,
          CASE p_kind WHEN 'receita' THEN 'receita_bruta' ELSE 'despesas_operacionais' END, 1000, 'workspace', p_actor);
  RETURN pg_catalog.jsonb_build_object('id', p_id, 'created', true, 'renamed', v_try > 0, 'name', v_name);
END;
$category$;
ALTER FUNCTION dz23_private.f3_c3_category(text, text, uuid, text, text, uuid, text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f3_c3_category(text, text, uuid, text, text, uuid, text) FROM PUBLIC;

-- ------------------------------------------------------------------------------------------------
-- 3. Entrada: uma empresa por chamada.
-- ------------------------------------------------------------------------------------------------
CREATE FUNCTION dz23_private.f3_sync_legacy_finance(p_tenant_id text, p_company_id text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $sync$
DECLARE
  c_actor constant text := 'sistema:migracao-f3-c3';
  c_doc_info constant text := 'dz23:f3:legacy-finance-document:v1';
  c_settlement_info constant text := 'dz23:f3:legacy-finance-settlement:v1';
  c_category_info constant text := 'dz23:f3:legacy-finance-category:v1';
  c_account_info constant text := 'dz23:f3:legacy-finance-bank-account:v1';
  c_entry_info constant text := 'dz23:fin-entry:v1';
  v_today date := pg_catalog.timezone('America/Sao_Paulo', pg_catalog.now())::date;
  r record;
  g record;
  v_item record;
  v_cat jsonb := '{}'::jsonb;        -- id antigo da categoria → {receita, despesa}
  v_cat_name jsonb := '{}'::jsonb;   -- nome (minúsculo) → id antigo da categoria
  v_cc jsonb := '{}'::jsonb;         -- id antigo do centro → id
  v_cc_name jsonb := '{}'::jsonb;    -- nome (minúsculo) → id do centro
  v_accounts jsonb := '{}'::jsonb;   -- bankAccountId antigo (texto) → id da conta
  v_rows jsonb := '[]'::jsonb;       -- títulos válidos, já convertidos
  v_not jsonb := '[]'::jsonb;        -- não migrados {resource, id, code, reason}
  v_warn jsonb := '[]'::jsonb;       -- avisos {resource, id, text}
  v_result jsonb;
  v_dirs text[];
  v_kind text;
  v_parent uuid;
  v_id uuid;
  v_other uuid;
  v_name text;
  v_try integer;
  v_direction text;
  v_status text;
  v_raw_status text;
  v_amount bigint;
  v_paid bigint;
  v_due date;
  v_competence date;
  v_paid_on date;
  v_party uuid;
  v_party_raw text;
  v_origin text;
  v_origin_ref text;
  v_group text;
  v_category uuid;
  v_cost_center uuid;
  v_account_raw text;
  v_method text;
  v_owner text;
  v_description text;
  v_index integer;
  v_sqlstate text;
  v_constraint text;
  v_doc_id uuid;
  v_doc_status text;
  v_sign integer;
  v_number integer;
  v_account uuid;
  v_settlement uuid;
  v_settings record;
  v_default_account uuid;
  v_created boolean;
  v_new_documents integer := 0;
  v_new_installments integer := 0;
  v_new_settlements integer := 0;
  v_source integer := 0;
  v_unchanged integer := 0;
  v_counts jsonb;
  v_rid uuid;
  v_ids jsonb;
BEGIN
  IF p_tenant_id IS NULL OR p_company_id IS NULL
     OR pg_catalog.char_length(p_tenant_id) NOT BETWEEN 1 AND 200 OR pg_catalog.char_length(p_company_id) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'DZ23_F3_MIGRA_FINANCEIRO_LEGADO_SCOPE_REQUIRED' USING ERRCODE = '22023',
      DETAIL = 'Informe o inquilino e a empresa: a cópia é sempre de uma empresa só.';
  END IF;
  -- Duas execuções para a mesma empresa fazem fila.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('dz23:f3-c3:' || p_tenant_id || pg_catalog.chr(31) || p_company_id, 0));

  -- Empresa inexistente (resto de teste, empresa removida): nada migra, tudo no relatório.
  PERFORM 1 FROM public.companies AS company WHERE company.id::text = p_company_id AND company.tenant_id = p_tenant_id;
  IF NOT FOUND THEN
    SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('resource', w.resource, 'id', w.id, 'code', 'empresa_inexistente',
             'reason', 'A empresa do registro não existe mais: nada foi copiado.') ORDER BY w.resource, w.id), '[]'::jsonb)
      INTO v_not
      FROM public.workspace_records AS w
     WHERE w.tenant_id = p_tenant_id AND w.company_id = p_company_id AND w.resource IN ('finance', 'finance-categories', 'finance-cost-centers');
    RETURN pg_catalog.jsonb_build_object('tenantId', p_tenant_id, 'companyId', p_company_id, 'migration', '20261203001000',
      'counts', pg_catalog.jsonb_build_object('documents', 0, 'installments', 0, 'settlements', 0, 'categories', 0, 'costCenters', 0, 'bankAccounts', 0,
        'source', pg_catalog.jsonb_array_length(v_not), 'migratedNow', 0, 'unchanged', 0),
      'notMigrated', v_not, 'warnings', '[]'::jsonb);
  END IF;

  PERFORM dz23_private.f3_provision_finance_defaults(p_tenant_id, p_company_id);
  SELECT s.pos_cash_account_id, s.pos_card_account_id INTO v_settings
    FROM public.fin_settings AS s WHERE s.tenant_id = p_tenant_id AND s.company_id = p_company_id;
  SELECT a.id INTO v_default_account FROM public.fin_bank_accounts AS a
   WHERE a.tenant_id = p_tenant_id AND a.company_id = p_company_id AND a.is_default;

  -- 3.1 Categorias antigas: tipo pelo uso nos títulos (por id ou pelo nome).
  FOR r IN
    SELECT w.id, w.data, w.created_at FROM public.workspace_records AS w
     WHERE w.tenant_id = p_tenant_id AND w.company_id = p_company_id AND w.resource = 'finance-categories' AND w.deleted_at IS NULL
     ORDER BY w.created_at, w.id
  LOOP
    BEGIN
      v_name := dz23_private.f2_e3_text(r.data -> 'name', 120);
      IF v_name IS NULL THEN
        v_not := v_not || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'finance-categories', 'id', r.id, 'code', 'nome_ausente',
          'reason', 'Categoria sem nome: não foi copiada.'));
        CONTINUE;
      END IF;
      SELECT pg_catalog.array_agg(DISTINCT CASE WHEN pg_catalog.lower(pg_catalog.btrim(f.data ->> 'direction')) IN ('pagar', 'out')
                                                  OR pg_catalog.lower(pg_catalog.btrim(f.data ->> 'recordType')) = 'payable' THEN 'pagar' ELSE 'receber' END)
        INTO v_dirs
        FROM public.workspace_records AS f
       WHERE f.tenant_id = p_tenant_id AND f.company_id = p_company_id AND f.resource = 'finance'
         AND (f.data ->> 'categoryId' = r.id::text
              OR (pg_catalog.lower(pg_catalog.btrim(f.data ->> 'category')) = pg_catalog.lower(v_name)
                  AND COALESCE(f.data ->> 'categoryId', '') NOT IN (SELECT o.id::text FROM public.workspace_records AS o
                                                                      WHERE o.tenant_id = p_tenant_id AND o.company_id = p_company_id
                                                                        AND o.resource = 'finance-categories' AND o.deleted_at IS NULL)));
      v_dirs := COALESCE(v_dirs, ARRAY[]::text[]);
      IF v_dirs = ARRAY['pagar'] THEN
        v_result := dz23_private.f3_c3_category(p_tenant_id, p_company_id, r.id, v_name, 'despesa', NULL, c_actor);
        v_id := NULLIF(v_result ->> 'id', '')::uuid;
        v_cat := v_cat || pg_catalog.jsonb_build_object(r.id::text, pg_catalog.jsonb_build_object('despesa', v_id));
      ELSIF v_dirs = ARRAY['receber'] THEN
        v_result := dz23_private.f3_c3_category(p_tenant_id, p_company_id, r.id, v_name, 'receita', NULL, c_actor);
        v_id := NULLIF(v_result ->> 'id', '')::uuid;
        v_cat := v_cat || pg_catalog.jsonb_build_object(r.id::text, pg_catalog.jsonb_build_object('receita', v_id));
      ELSE
        v_result := dz23_private.f3_c3_category(p_tenant_id, p_company_id, r.id, v_name, 'receita', NULL, c_actor);
        v_id := NULLIF(v_result ->> 'id', '')::uuid;
        v_other := dz23_private.deterministic_uuid(c_category_info, ARRAY[p_tenant_id, p_company_id, r.id::text, 'despesa']);
        v_result := v_result || pg_catalog.jsonb_build_object('second', dz23_private.f3_c3_category(p_tenant_id, p_company_id, v_other, v_name || ' (despesa)', 'despesa', NULL, c_actor));
        v_other := NULLIF(v_result #>> '{second,id}', '')::uuid;
        v_cat := v_cat || pg_catalog.jsonb_build_object(r.id::text, pg_catalog.jsonb_build_object('receita', v_id, 'despesa', v_other));
        v_warn := v_warn || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'finance-categories', 'id', r.id,
          'text', CASE WHEN pg_catalog.cardinality(v_dirs) = 0 THEN 'categoria sem uso virou duas (receita e despesa)'
                       ELSE 'categoria usada a pagar e a receber virou duas (receita e despesa)' END));
      END IF;
      IF v_id IS NULL THEN
        v_not := v_not || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'finance-categories', 'id', r.id, 'code', 'id_em_uso',
          'reason', 'O id desta categoria já é usado no financeiro novo por outro cadastro: não foi copiada.'));
      ELSE
        IF (v_result ->> 'renamed')::boolean OR COALESCE((v_result #>> '{second,renamed}')::boolean, false) THEN
          v_warn := v_warn || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'finance-categories', 'id', r.id,
            'text', 'já havia categoria com o mesmo nome; esta entrou como «' || COALESCE(v_result ->> 'name', v_result #>> '{second,name}') || '»'));
        END IF;
        UPDATE public.workspace_records AS w SET data = w.data || pg_catalog.jsonb_build_object('__migratedTo', 'fin_categories')
         WHERE w.tenant_id = p_tenant_id AND w.company_id = p_company_id AND w.id = r.id AND (w.data ->> '__migratedTo') IS DISTINCT FROM 'fin_categories';
      END IF;
      IF NOT v_cat_name ? pg_catalog.lower(v_name) THEN
        v_cat_name := v_cat_name || pg_catalog.jsonb_build_object(pg_catalog.lower(v_name), r.id::text);
      END IF;
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_constraint = CONSTRAINT_NAME;
      v_not := v_not || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'finance-categories', 'id', r.id, 'code', 'erro_banco',
        'reason', 'Erro de banco ao copiar (' || v_sqlstate || COALESCE(', ' || NULLIF(v_constraint, ''), '') || ').', 'sqlstate', v_sqlstate,
        'constraint', NULLIF(v_constraint, '')));
    END;
  END LOOP;

  -- 3.2 Centros de custo antigos, com o mesmo id; nome repetido ganha " (2)", " (3)"...
  FOR r IN
    SELECT w.id, w.data FROM public.workspace_records AS w
     WHERE w.tenant_id = p_tenant_id AND w.company_id = p_company_id AND w.resource = 'finance-cost-centers' AND w.deleted_at IS NULL
     ORDER BY w.created_at, w.id
  LOOP
    BEGIN
      v_name := dz23_private.f2_e3_text(r.data -> 'name', 110);
      IF v_name IS NULL THEN
        v_not := v_not || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'finance-cost-centers', 'id', r.id, 'code', 'nome_ausente',
          'reason', 'Centro de custo sem nome: não foi copiado.'));
        CONTINUE;
      END IF;
      PERFORM 1 FROM public.fin_cost_centers AS c WHERE c.id = r.id AND c.tenant_id = p_tenant_id AND c.company_id = p_company_id;
      IF NOT FOUND THEN
        PERFORM 1 FROM public.fin_cost_centers AS c WHERE c.id = r.id;
        IF FOUND THEN
          v_not := v_not || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'finance-cost-centers', 'id', r.id, 'code', 'id_em_uso',
            'reason', 'O id deste centro de custo já é usado no financeiro novo: não foi copiado.'));
          CONTINUE;
        END IF;
        v_try := 1;
        v_kind := v_name;
        LOOP
          PERFORM 1 FROM public.fin_cost_centers AS c
           WHERE c.tenant_id = p_tenant_id AND c.company_id = p_company_id AND pg_catalog.lower(pg_catalog.btrim(c.name)) = pg_catalog.lower(v_kind);
          EXIT WHEN NOT FOUND;
          v_try := v_try + 1;
          v_kind := v_name || ' (' || v_try || ')';
        END LOOP;
        INSERT INTO public.fin_cost_centers (id, tenant_id, company_id, name, legacy_source, created_by)
        VALUES (r.id, p_tenant_id, p_company_id, v_kind, 'workspace', c_actor);
        IF v_try > 1 THEN
          v_warn := v_warn || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'finance-cost-centers', 'id', r.id,
            'text', 'já havia centro de custo com o mesmo nome; este entrou como «' || v_kind || '»'));
        END IF;
      END IF;
      v_cc := v_cc || pg_catalog.jsonb_build_object(r.id::text, r.id);
      IF NOT v_cc_name ? pg_catalog.lower(v_name) THEN
        v_cc_name := v_cc_name || pg_catalog.jsonb_build_object(pg_catalog.lower(v_name), r.id);
      END IF;
      UPDATE public.workspace_records AS w SET data = w.data || pg_catalog.jsonb_build_object('__migratedTo', 'fin_cost_centers')
       WHERE w.tenant_id = p_tenant_id AND w.company_id = p_company_id AND w.id = r.id AND (w.data ->> '__migratedTo') IS DISTINCT FROM 'fin_cost_centers';
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_constraint = CONSTRAINT_NAME;
      v_not := v_not || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'finance-cost-centers', 'id', r.id, 'code', 'erro_banco',
        'reason', 'Erro de banco ao copiar (' || v_sqlstate || COALESCE(', ' || NULLIF(v_constraint, ''), '') || ').', 'sqlstate', v_sqlstate,
        'constraint', NULLIF(v_constraint, '')));
    END;
  END LOOP;

  -- 3.3 Títulos: confere e converte cada registro (nada é gravado no razão ainda).
  FOR r IN
    SELECT w.id, w.data, w.created_at, w.updated_at, w.deleted_at, w.created_by FROM public.workspace_records AS w
     WHERE w.tenant_id = p_tenant_id AND w.company_id = p_company_id AND w.resource = 'finance'
     ORDER BY w.created_at, w.id
  LOOP
    v_source := v_source + 1;
    BEGIN
      v_direction := CASE WHEN pg_catalog.lower(pg_catalog.btrim(r.data ->> 'direction')) IN ('pagar', 'out')
                            OR pg_catalog.lower(pg_catalog.btrim(r.data ->> 'recordType')) = 'payable' THEN 'pagar' ELSE 'receber' END;
      v_kind := CASE v_direction WHEN 'receber' THEN 'receita' ELSE 'despesa' END;

      -- Valor: amountCents (inteiro) ou amount (reais).
      IF pg_catalog.jsonb_typeof(r.data -> 'amountCents') = 'number' AND (r.data ->> 'amountCents') ~ '^-?[0-9]{1,16}$' THEN
        v_amount := (r.data ->> 'amountCents')::bigint;
      ELSIF r.data ? 'amount' AND pg_catalog.jsonb_typeof(r.data -> 'amount') <> 'null'
            AND NOT (pg_catalog.jsonb_typeof(r.data -> 'amount') = 'string' AND pg_catalog.btrim(r.data ->> 'amount') = '') THEN
        v_amount := dz23_private.f3_c3_cents(r.data -> 'amount');
        IF v_amount IS NULL THEN
          v_not := v_not || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'finance', 'id', r.id, 'code', 'valor_nao_numerico',
            'reason', 'Valor não numérico: confira o valor no sistema antigo e lance o título de novo no Financeiro.'));
          CONTINUE;
        END IF;
      ELSE
        v_not := v_not || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'finance', 'id', r.id, 'code', 'valor_ausente',
          'reason', 'Título sem valor: lance de novo no Financeiro com o valor certo.'));
        CONTINUE;
      END IF;
      IF v_amount <= 0 OR v_amount > 9007199254740991 THEN
        v_not := v_not || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'finance', 'id', r.id,
          'code', CASE WHEN v_amount = 0 THEN 'valor_zero' WHEN v_amount < 0 THEN 'valor_negativo' ELSE 'valor_grande_demais' END,
          'reason', CASE WHEN v_amount = 0 THEN 'Título com valor zero: não foi copiado.'
                         WHEN v_amount < 0 THEN 'Título com valor negativo: lance como conta a pagar ou a receber com valor positivo.'
                         ELSE 'Valor acima do limite do sistema: confira o valor.' END));
        CONTINUE;
      END IF;

      -- Vencimento.
      v_due := COALESCE(dz23_private.f3_c3_date(r.data -> 'dueAt'), dz23_private.f3_c3_date(r.data -> 'dueDate'));
      IF v_due IS NULL OR v_due < DATE '1900-01-01' OR v_due > DATE '2200-12-31' THEN
        v_not := v_not || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'finance', 'id', r.id,
          'code', CASE WHEN COALESCE(r.data ->> 'dueAt', r.data ->> 'dueDate', '') = '' THEN 'vencimento_ausente' ELSE 'vencimento_invalido' END,
          'reason', CASE WHEN COALESCE(r.data ->> 'dueAt', r.data ->> 'dueDate', '') = '' THEN 'Título sem vencimento: lance de novo no Financeiro com a data de vencimento.'
                         ELSE 'Vencimento inválido: lance de novo no Financeiro com uma data válida.' END));
        CONTINUE;
      END IF;
      v_competence := COALESCE(dz23_private.f3_c3_date(r.data -> 'competenceDate'), v_due);
      IF v_competence < DATE '1900-01-01' OR v_competence > DATE '2200-12-31' THEN
        v_competence := v_due;
      END IF;

      -- Situação e pago.
      v_raw_status := pg_catalog.lower(pg_catalog.btrim(COALESCE(r.data ->> 'status', '')));
      IF pg_catalog.jsonb_typeof(r.data -> 'paidAmountCents') = 'number' AND (r.data ->> 'paidAmountCents') ~ '^[0-9]{1,16}$' THEN
        v_paid := (r.data ->> 'paidAmountCents')::bigint;
      ELSE
        v_paid := GREATEST(COALESCE(dz23_private.f3_c3_cents(r.data -> 'paidAmount'), 0), 0);
      END IF;
      IF r.deleted_at IS NOT NULL OR v_raw_status IN ('cancelada', 'cancelado', 'cancelled', 'canceled') THEN
        IF (r.deleted_at IS NOT NULL AND v_raw_status IN ('paga', 'paid', 'pago')) OR v_paid > 0 THEN
          v_not := v_not || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'finance', 'id', r.id, 'code', 'excluido_com_baixa',
            'reason', CASE WHEN r.deleted_at IS NOT NULL THEN 'Título excluído no sistema antigo, mas com pagamento registrado (inconsistente): confira e, se o dinheiro entrou, lance a baixa no Financeiro.'
                           ELSE 'Título cancelado no sistema antigo, mas com pagamento registrado (inconsistente): confira e, se o dinheiro entrou, lance a baixa no Financeiro.' END));
          CONTINUE;
        END IF;
        v_status := 'cancelada';
        v_paid := 0;
      ELSIF v_raw_status IN ('paga', 'paid', 'pago') THEN
        v_status := 'paga';
        IF v_paid <= 0 THEN
          v_paid := v_amount;
        ELSIF v_paid > v_amount THEN
          v_warn := v_warn || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'finance', 'id', r.id,
            'text', 'valor pago maior que o título; a baixa ficou com o valor do título'));
          v_paid := v_amount;
        ELSIF v_paid < v_amount THEN
          v_status := 'parcial';
        END IF;
      ELSIF v_paid > 0 THEN
        IF v_paid >= v_amount THEN
          v_warn := v_warn || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'finance', 'id', r.id,
            'text', 'título aberto com pagamento total registrado; migrado como pago'));
          v_paid := v_amount;
          v_status := 'paga';
        ELSE
          v_status := 'parcial';
        END IF;
      ELSE
        v_status := 'aberta';
        v_paid := 0;
      END IF;
      v_paid_on := NULL;
      IF v_status IN ('paga', 'parcial') THEN
        v_paid_on := dz23_private.f3_c3_date(r.data -> 'paidAt');
        IF v_paid_on IS NULL OR v_paid_on < DATE '1900-01-01' OR v_paid_on > v_today THEN
          v_paid_on := LEAST(pg_catalog.timezone('America/Sao_Paulo', r.updated_at)::date, v_today);
          v_warn := v_warn || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'finance', 'id', r.id,
            'text', 'sem data de pagamento; a baixa ficou na data da última alteração (' || pg_catalog.to_char(v_paid_on, 'DD/MM/YYYY') || ')'));
        END IF;
      END IF;

      -- Pessoa da própria empresa.
      v_party := NULL;
      v_party_raw := COALESCE(NULLIF(r.data ->> 'partyId', ''), NULLIF(r.data ->> 'customerId', ''), NULLIF(r.data ->> 'clientId', ''));
      IF v_party_raw IS NOT NULL THEN
        v_party := dz23_private.f2_e3_uuid(v_party_raw);
        IF v_party IS NOT NULL THEN
          PERFORM 1 FROM public.parties AS p WHERE p.tenant_id = p_tenant_id AND p.company_id = p_company_id AND p.id = v_party;
          IF NOT FOUND THEN
            v_party := NULL;
          END IF;
        END IF;
        IF v_party IS NULL AND r.data ? 'partyId' THEN
          v_warn := v_warn || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'finance', 'id', r.id,
            'text', 'a pessoa do título não existe no cadastro desta empresa; migrado sem pessoa'));
        END IF;
      END IF;

      -- Origem e referência.
      v_origin := pg_catalog.lower(pg_catalog.btrim(COALESCE(r.data ->> 'origin', '')));
      v_origin_ref := NULL;
      IF v_origin = 'venda' THEN
        v_origin_ref := dz23_private.f2_e3_uuid(r.data ->> 'saleId')::text;
      ELSIF v_origin = 'comissao' THEN
        v_origin_ref := dz23_private.f2_e3_uuid(r.data ->> 'payoutId')::text;
      ELSIF v_origin = 'contrato' THEN
        IF dz23_private.f2_e3_uuid(r.data ->> 'saleId') IS NOT NULL THEN
          v_origin_ref := dz23_private.f2_e3_uuid(r.data ->> 'saleId')::text;
        ELSIF dz23_private.f2_e3_text(r.data -> 'contractId', 120) IS NOT NULL THEN
          -- Título do contrato sem venda: um por registro (cada mês é um título; não junta competências).
          v_origin_ref := dz23_private.f2_e3_text(r.data -> 'contractId', 120) || ':' || r.id::text;
        END IF;
      ELSIF v_origin = 'pdv' THEN
        IF (r.data ->> 'paymentIndex') ~ '^[0-9]{1,4}$' THEN
          v_index := (r.data ->> 'paymentIndex')::integer;
        ELSE
          SELECT e.payment_index INTO v_index FROM public.pos_finance_ledger_entries AS e
           WHERE e.tenant_id = p_tenant_id AND e.company_id = p_company_id AND e.workspace_record_id = r.id AND e.movement_type = 'pos_sale'
           ORDER BY e.created_at LIMIT 1;
        END IF;
        IF dz23_private.f2_e3_uuid(r.data ->> 'saleId') IS NOT NULL AND v_index IS NOT NULL THEN
          v_origin_ref := dz23_private.f2_e3_uuid(r.data ->> 'saleId')::text || ':' || v_index::text;
        END IF;
        v_index := NULL;
      END IF;
      IF v_origin NOT IN ('venda', 'comissao', 'contrato', 'pdv') OR v_origin_ref IS NULL THEN
        IF v_origin IN ('venda', 'comissao', 'contrato', 'pdv') THEN
          v_warn := v_warn || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'finance', 'id', r.id,
            'text', 'origem «' || v_origin || '» sem a referência (venda, pagamento ou contrato); migrado como título avulso'));
        END IF;
        v_origin := 'migracao';
        v_origin_ref := NULL;
      ELSIF v_origin IN ('venda', 'comissao', 'contrato', 'pdv') AND v_direction <> (CASE v_origin WHEN 'comissao' THEN 'pagar' ELSE 'receber' END) THEN
        v_warn := v_warn || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'finance', 'id', r.id,
          'text', 'origem «' || v_origin || '» com direção trocada; migrado como título avulso'));
        v_origin := 'migracao';
        v_origin_ref := NULL;
      END IF;
      -- Parcelas da mesma venda/contrato ficam juntas; o resto é um título por registro.
      v_group := CASE WHEN v_origin IN ('venda', 'contrato') AND v_origin_ref !~ ':' THEN 'venda:' || v_origin_ref
                      WHEN v_origin IN ('comissao', 'pdv') THEN v_origin || ':' || v_origin_ref
                      ELSE 'registro:' || r.id::text END;

      -- Categoria: id antigo → por nome → padrão da origem → "Sem categoria" em Importadas.
      v_category := NULL;
      IF v_cat ? (r.data ->> 'categoryId') THEN
        v_category := NULLIF(v_cat -> (r.data ->> 'categoryId') ->> v_kind, '')::uuid;
      END IF;
      IF v_category IS NULL AND dz23_private.f2_e3_uuid(r.data ->> 'categoryId') IS NOT NULL THEN
        SELECT c.id INTO v_category FROM public.fin_categories AS c
         WHERE c.tenant_id = p_tenant_id AND c.company_id = p_company_id AND c.id = dz23_private.f2_e3_uuid(r.data ->> 'categoryId') AND c.kind = v_kind;
      END IF;
      v_name := dz23_private.f2_e3_text(r.data -> 'category', 100);
      IF v_category IS NULL AND v_name IS NOT NULL THEN
        IF v_cat_name ? pg_catalog.lower(v_name) THEN
          v_category := NULLIF(v_cat -> (v_cat_name ->> pg_catalog.lower(v_name)) ->> v_kind, '')::uuid;
        END IF;
        IF v_category IS NULL THEN
          SELECT c.id INTO v_category FROM public.fin_categories AS c
           WHERE c.tenant_id = p_tenant_id AND c.company_id = p_company_id AND c.kind = v_kind AND c.active
             AND pg_catalog.lower(pg_catalog.btrim(c.name)) = pg_catalog.lower(v_name)
           ORDER BY c.parent_id NULLS FIRST, c.id LIMIT 1;
        END IF;
        IF v_category IS NULL THEN
          v_parent := (dz23_private.f3_c3_category(p_tenant_id, p_company_id,
            dz23_private.deterministic_uuid(c_category_info, ARRAY[p_tenant_id, p_company_id, 'importadas', v_kind]),
            CASE v_kind WHEN 'receita' THEN 'Importadas (receitas)' ELSE 'Importadas (despesas)' END, v_kind, NULL, c_actor) ->> 'id')::uuid;
          v_category := (dz23_private.f3_c3_category(p_tenant_id, p_company_id,
            dz23_private.deterministic_uuid(c_category_info, ARRAY[p_tenant_id, p_company_id, 'nome', v_kind, pg_catalog.lower(v_name)]),
            v_name, v_kind, v_parent, c_actor) ->> 'id')::uuid;
          IF v_category IS NOT NULL THEN
            v_warn := v_warn || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'finance', 'id', r.id,
              'text', 'a categoria «' || v_name || '» não tinha cadastro; foi criada em Importadas'));
          END IF;
        END IF;
      ELSIF v_category IS NULL AND (r.data ->> 'categoryId') IS NOT NULL THEN
        v_warn := v_warn || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'finance', 'id', r.id,
          'text', 'a categoria do título não foi encontrada; migrado com a categoria padrão'));
      END IF;
      IF v_category IS NULL THEN
        IF v_origin IN ('venda', 'contrato', 'pdv') OR v_origin = 'comissao' THEN
          SELECT c.id INTO v_category FROM public.fin_categories AS c
           WHERE c.tenant_id = p_tenant_id AND c.company_id = p_company_id
             AND c.system_key = CASE WHEN v_origin = 'comissao' THEN 'comissoes' ELSE 'vendas_produtos' END AND c.kind = v_kind;
          IF v_category IS NULL THEN
            v_not := v_not || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'finance', 'id', r.id, 'code', 'categoria_sistema_faltando',
              'reason', 'Falta a categoria de sistema «' || CASE WHEN v_origin = 'comissao' THEN 'Comissões de vendas' ELSE 'Vendas de produtos' END
                        || '» nesta empresa: recrie os padrões do financeiro e rode a cópia de novo.'));
            CONTINUE;
          END IF;
        ELSE
          v_parent := (dz23_private.f3_c3_category(p_tenant_id, p_company_id,
            dz23_private.deterministic_uuid(c_category_info, ARRAY[p_tenant_id, p_company_id, 'importadas', v_kind]),
            CASE v_kind WHEN 'receita' THEN 'Importadas (receitas)' ELSE 'Importadas (despesas)' END, v_kind, NULL, c_actor) ->> 'id')::uuid;
          v_category := (dz23_private.f3_c3_category(p_tenant_id, p_company_id,
            dz23_private.deterministic_uuid(c_category_info, ARRAY[p_tenant_id, p_company_id, 'nome', v_kind, 'sem categoria']),
            'Sem categoria', v_kind, v_parent, c_actor) ->> 'id')::uuid;
          IF v_category IS NULL THEN
            v_not := v_not || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'finance', 'id', r.id, 'code', 'categoria_sistema_faltando',
              'reason', 'Não foi possível criar a categoria «Sem categoria» em Importadas: confira as categorias do Financeiro.'));
            CONTINUE;
          END IF;
          v_warn := v_warn || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'finance', 'id', r.id,
            'text', 'título sem categoria; ficou em Importadas › Sem categoria'));
        END IF;
      END IF;

      -- Centro de custo: id antigo → id do razão → nome.
      v_cost_center := NULL;
      IF v_cc ? (r.data ->> 'costCenterId') THEN
        v_cost_center := (v_cc ->> (r.data ->> 'costCenterId'))::uuid;
      ELSIF dz23_private.f2_e3_uuid(r.data ->> 'costCenterId') IS NOT NULL THEN
        SELECT c.id INTO v_cost_center FROM public.fin_cost_centers AS c
         WHERE c.tenant_id = p_tenant_id AND c.company_id = p_company_id AND c.id = dz23_private.f2_e3_uuid(r.data ->> 'costCenterId');
      END IF;
      IF v_cost_center IS NULL AND dz23_private.f2_e3_text(r.data -> 'costCenter', 120) IS NOT NULL THEN
        v_cost_center := (v_cc_name ->> pg_catalog.lower(dz23_private.f2_e3_text(r.data -> 'costCenter', 120)))::uuid;
        IF v_cost_center IS NULL THEN
          SELECT c.id INTO v_cost_center FROM public.fin_cost_centers AS c
           WHERE c.tenant_id = p_tenant_id AND c.company_id = p_company_id
             AND pg_catalog.lower(pg_catalog.btrim(c.name)) = pg_catalog.lower(dz23_private.f2_e3_text(r.data -> 'costCenter', 120));
        END IF;
      END IF;
      IF v_cost_center IS NULL AND (COALESCE(r.data ->> 'costCenterId', '') <> '' OR COALESCE(r.data ->> 'costCenter', '') <> '') THEN
        v_warn := v_warn || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'finance', 'id', r.id,
          'text', 'o centro de custo do título não foi encontrado; migrado sem centro de custo'));
      END IF;

      v_account_raw := NULLIF(pg_catalog.left(pg_catalog.btrim(COALESCE(r.data ->> 'bankAccountId', '')), 200), '');
      v_method := dz23_private.f3_c3_method(r.data ->> 'paymentMethod');
      v_owner := COALESCE(dz23_private.f2_e3_text(r.data -> 'ownerId', 200), NULLIF(pg_catalog.left(pg_catalog.btrim(COALESCE(r.created_by, '')), 200), ''), c_actor);
      v_description := pg_catalog.left(COALESCE(dz23_private.f2_e3_text(r.data -> 'description', 300), dz23_private.f2_e3_text(r.data -> 'customer', 300),
        dz23_private.f2_e3_text(r.data -> 'customerName', 300), dz23_private.f2_e3_text(r.data -> 'supplier', 300), 'Título importado do financeiro antigo'), 300);

      v_rows := v_rows || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
        'rid', r.id, 'group', v_direction || '|' || v_group, 'direction', v_direction, 'origin', v_origin, 'originRef', v_origin_ref,
        'amount', v_amount, 'due', v_due, 'competence', v_competence, 'status', v_status, 'paid', v_paid, 'paidOn', v_paid_on,
        'deleted', r.deleted_at IS NOT NULL, 'party', v_party, 'category', v_category, 'costCenter', v_cost_center, 'accountRaw', v_account_raw,
        'method', v_method, 'owner', v_owner, 'description', v_description,
        'notes', dz23_private.f2_e3_text(r.data -> 'notes', 3000), 'hint', CASE WHEN (r.data ->> 'installment') ~ '^[0-9]{1,3}$' THEN (r.data ->> 'installment')::integer END,
        'createdAt', r.created_at, 'createdBy', NULLIF(pg_catalog.left(pg_catalog.btrim(COALESCE(r.created_by, '')), 200), '')));
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_constraint = CONSTRAINT_NAME;
      v_not := v_not || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'finance', 'id', r.id, 'code', 'erro_banco',
        'reason', 'Erro de banco ao copiar (' || v_sqlstate || COALESCE(', ' || NULLIF(v_constraint, ''), '') || ').', 'sqlstate', v_sqlstate,
        'constraint', NULLIF(v_constraint, '')));
    END;
  END LOOP;

  -- 3.4 Contas citadas nos títulos: mesmo id se for uuid livre ou da empresa; senão HKDF.
  FOR r IN
    SELECT x.value ->> 'accountRaw' AS raw, pg_catalog.min((x.value ->> 'paidOn')::date) AS first_paid,
           (pg_catalog.array_agg(x.value ->> 'rid' ORDER BY x.value ->> 'rid'))[1] AS first_record
      FROM pg_catalog.jsonb_array_elements(v_rows) AS x(value)
     WHERE x.value ->> 'accountRaw' IS NOT NULL
     GROUP BY x.value ->> 'accountRaw'
     ORDER BY 1
  LOOP
    BEGIN
      v_id := dz23_private.f2_e3_uuid(r.raw);
      v_created := false;
      IF v_id IS NOT NULL THEN
        PERFORM 1 FROM public.fin_bank_accounts AS a WHERE a.id = v_id AND a.tenant_id = p_tenant_id AND a.company_id = p_company_id;
        IF FOUND THEN
          v_accounts := v_accounts || pg_catalog.jsonb_build_object(r.raw, v_id);
          CONTINUE;
        END IF;
        PERFORM 1 FROM public.fin_bank_accounts AS a WHERE a.id = v_id;
        IF FOUND THEN
          v_id := NULL;
        END IF;
      END IF;
      IF v_id IS NULL THEN
        v_id := dz23_private.deterministic_uuid(c_account_info, ARRAY[p_tenant_id, p_company_id, r.raw]);
        v_warn := v_warn || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'finance', 'id', r.first_record,
          'text', 'a conta «' || pg_catalog.left(r.raw, 40) || '» do sistema antigo não tinha id válido; entrou com id novo'));
      END IF;
      INSERT INTO public.fin_bank_accounts (id, tenant_id, company_id, name, kind, opening_balance_cents, opening_date, is_default, active, legacy_source, created_by)
      VALUES (v_id, p_tenant_id, p_company_id, 'Conta importada (…' || pg_catalog.right(r.raw, 4) || ')', 'corrente', 0, COALESCE(r.first_paid, v_today),
              false, true, 'workspace', c_actor)
      ON CONFLICT (id) DO NOTHING;
      -- Aviso pela origem da conta (não pelo INSERT): a segunda execução devolve o mesmo aviso.
      PERFORM 1 FROM public.fin_bank_accounts AS a
       WHERE a.id = v_id AND a.tenant_id = p_tenant_id AND a.company_id = p_company_id AND a.legacy_source = 'workspace';
      IF FOUND THEN
        v_warn := v_warn || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'finance', 'id', r.first_record,
          'text', 'a conta «Conta importada (…' || pg_catalog.right(r.raw, 4) || ')» foi criada com saldo inicial zero; confira o saldo inicial em Financeiro › Contas'));
      END IF;
      v_accounts := v_accounts || pg_catalog.jsonb_build_object(r.raw, v_id);
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_constraint = CONSTRAINT_NAME;
      v_warn := v_warn || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'finance', 'id', r.first_record,
        'text', 'a conta «' || pg_catalog.left(r.raw, 40) || '» não pôde ser criada (' || v_sqlstate || '); os títulos usam a conta padrão'));
    END;
  END LOOP;

  -- 3.5 Um título (documento) por grupo, com as parcelas na ordem de vencimento.
  FOR g IN
    SELECT x.value ->> 'group' AS group_key, pg_catalog.jsonb_agg(x.value ORDER BY (x.value ->> 'due')::date, (x.value ->> 'hint')::integer NULLS LAST, x.value ->> 'rid') AS items
      FROM pg_catalog.jsonb_array_elements(v_rows) AS x(value)
     GROUP BY x.value ->> 'group'
     ORDER BY 1
  LOOP
    v_ids := (SELECT pg_catalog.jsonb_agg(item.value -> 'rid') FROM pg_catalog.jsonb_array_elements(g.items) AS item(value));
    BEGIN
      SELECT item.value ->> 'direction' AS direction, item.value ->> 'origin' AS origin, item.value ->> 'originRef' AS origin_ref,
             (item.value ->> 'category')::uuid AS category_id, NULLIF(item.value ->> 'costCenter', '')::uuid AS cost_center_id,
             NULLIF(item.value ->> 'party', '')::uuid AS party_id, item.value ->> 'owner' AS owner_id, item.value ->> 'description' AS description,
             COALESCE(item.value ->> 'createdBy', c_actor) AS created_by
        INTO v_item
        FROM pg_catalog.jsonb_array_elements(g.items) AS item(value) LIMIT 1;
      v_sign := CASE v_item.direction WHEN 'receber' THEN 1 ELSE -1 END;
      v_doc_id := dz23_private.deterministic_uuid(c_doc_info, ARRAY[p_tenant_id, p_company_id, pg_catalog.split_part(g.group_key, '|', 2)]);
      v_origin := v_item.origin;
      v_origin_ref := v_item.origin_ref;

      -- Já migrado (mesmo documento): parcelas que já existem contam como sem mudança; parcela nova de
      -- um título já copiado não entra (o título do razão não muda de valor).
      PERFORM 1 FROM public.fin_documents AS d WHERE d.id = v_doc_id AND d.tenant_id = p_tenant_id AND d.company_id = p_company_id;
      IF FOUND THEN
        FOR v_item IN SELECT (item.value ->> 'rid')::uuid AS rid, (item.value ->> 'deleted')::boolean AS deleted
                        FROM pg_catalog.jsonb_array_elements(g.items) AS item(value) LOOP
          PERFORM 1 FROM public.fin_installments AS i WHERE i.id = v_item.rid AND i.document_id = v_doc_id;
          IF FOUND THEN
            v_unchanged := v_unchanged + 1;
            IF v_item.deleted THEN
              v_warn := v_warn || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'finance', 'id', v_item.rid,
                'text', 'título excluído no sistema antigo; entrou como parcela cancelada'));
            END IF;
          ELSE
            v_not := v_not || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'finance', 'id', v_item.rid, 'code', 'titulo_ja_migrado',
              'reason', 'O título desta origem já foi copiado antes; esta parcela nova não entrou: lance-a no Financeiro.'));
          END IF;
        END LOOP;
        CONTINUE;
      END IF;

      -- Id de parcela já usado no razão (fora desta cópia): não migra o grupo.
      PERFORM 1 FROM public.fin_installments AS i
       WHERE i.id IN (SELECT (item.value ->> 'rid')::uuid FROM pg_catalog.jsonb_array_elements(g.items) AS item(value));
      IF FOUND THEN
        v_not := v_not || (SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('resource', 'finance', 'id', item.value ->> 'rid', 'code', 'id_em_uso',
            'reason', 'O id deste título já é usado no financeiro novo: não foi copiado.'))
          FROM pg_catalog.jsonb_array_elements(g.items) AS item(value));
        CONTINUE;
      END IF;
      IF pg_catalog.jsonb_array_length(g.items) > 360 THEN
        v_not := v_not || (SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('resource', 'finance', 'id', item.value ->> 'rid', 'code', 'parcelas_demais',
            'reason', 'Mais de 360 parcelas na mesma origem: não foi copiado.'))
          FROM pg_catalog.jsonb_array_elements(g.items) AS item(value));
        CONTINUE;
      END IF;

      -- Origem travada que já existe no razão com outro título (lançada depois pela C1/C2): avulso.
      IF v_origin IN ('venda', 'contrato', 'pdv', 'comissao') THEN
        PERFORM 1 FROM public.fin_documents AS d
         WHERE d.tenant_id = p_tenant_id AND d.company_id = p_company_id AND d.origin = v_origin AND d.origin_ref = v_origin_ref;
        IF FOUND THEN
          v_warn := v_warn || (SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('resource', 'finance', 'id', item.value ->> 'rid',
              'text', 'já existe no razão um título desta mesma origem; este entrou como título avulso'))
            FROM pg_catalog.jsonb_array_elements(g.items) AS item(value));
          v_origin := 'migracao';
          v_origin_ref := NULL;
        END IF;
      END IF;

      IF pg_catalog.jsonb_array_length(g.items) > 1 AND (
           SELECT pg_catalog.count(DISTINCT (item.value ->> 'category', item.value ->> 'costCenter')) FROM pg_catalog.jsonb_array_elements(g.items) AS item(value)) > 1 THEN
        v_warn := v_warn || (SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('resource', 'finance', 'id', item.value ->> 'rid',
            'text', 'as parcelas desta origem tinham categorias ou centros diferentes; o título ficou com os da primeira parcela'))
          FROM pg_catalog.jsonb_array_elements(g.items) AS item(value));
      END IF;

      v_doc_status := CASE WHEN (SELECT pg_catalog.bool_and(item.value ->> 'status' = 'cancelada') FROM pg_catalog.jsonb_array_elements(g.items) AS item(value))
                           THEN 'cancelado' ELSE 'ativo' END;
      INSERT INTO public.fin_documents (id, tenant_id, company_id, direction, party_id, description, competence_date, origin, origin_ref, total_cents,
                                        installments_count, fine_bp, interest_monthly_bp, status, owner_id, notes, legacy_source, created_at, created_by, updated_by)
      SELECT v_doc_id, p_tenant_id, p_company_id, v_item.direction,
             (SELECT NULLIF(item.value ->> 'party', '')::uuid FROM pg_catalog.jsonb_array_elements(g.items) AS item(value) WHERE item.value ->> 'party' IS NOT NULL LIMIT 1),
             v_item.description,
             (SELECT pg_catalog.min((item.value ->> 'competence')::date) FROM pg_catalog.jsonb_array_elements(g.items) AS item(value)),
             v_origin, v_origin_ref,
             (SELECT pg_catalog.sum((item.value ->> 'amount')::bigint) FROM pg_catalog.jsonb_array_elements(g.items) AS item(value)),
             pg_catalog.jsonb_array_length(g.items), 0, 0, v_doc_status, v_item.owner_id,
             pg_catalog.left(pg_catalog.concat_ws(E'\n\n',
               'Importado do financeiro antigo (registro' || CASE WHEN pg_catalog.jsonb_array_length(g.items) > 1 THEN 's ' ELSE ' ' END
                 || (SELECT pg_catalog.string_agg(item.value ->> 'rid', ', ') FROM pg_catalog.jsonb_array_elements(g.items) AS item(value)) || ').',
               (SELECT pg_catalog.string_agg(item.value ->> 'notes', E'\n') FROM pg_catalog.jsonb_array_elements(g.items) AS item(value))), 4000),
             'workspace',
             (SELECT pg_catalog.min((item.value ->> 'createdAt')::timestamp with time zone) FROM pg_catalog.jsonb_array_elements(g.items) AS item(value)),
             v_item.created_by, c_actor
      ON CONFLICT (id) DO NOTHING;
      INSERT INTO public.fin_allocations (tenant_id, company_id, document_id, line, category_id, cost_center_id, amount_cents, created_by)
      SELECT p_tenant_id, p_company_id, v_doc_id, 1, v_item.category_id, v_item.cost_center_id,
             (SELECT pg_catalog.sum((item.value ->> 'amount')::bigint) FROM pg_catalog.jsonb_array_elements(g.items) AS item(value)), c_actor
      ON CONFLICT DO NOTHING;
      -- Competência do título (ledger-postings.ts documentEntries: [documento, 'documento', revisão 0, linha 0]).
      INSERT INTO public.fin_ledger_entries (id, tenant_id, company_id, basis, entry_date, amount_cents, category_id, cost_center_id, bank_account_id, party_id,
                                             document_id, source_kind, description, created_by)
      SELECT dz23_private.deterministic_uuid(c_entry_info, ARRAY[v_doc_id::text, 'documento', '0', '0']), p_tenant_id, p_company_id, 'competencia', d.competence_date,
             v_sign * d.total_cents, v_item.category_id, v_item.cost_center_id, NULL, d.party_id, v_doc_id, 'documento', d.description, c_actor
        FROM public.fin_documents AS d WHERE d.id = v_doc_id
      ON CONFLICT (id) DO NOTHING;
      v_new_documents := v_new_documents + 1;

      v_number := 0;
      FOR v_item IN
        SELECT (item.value ->> 'rid')::uuid AS rid, (item.value ->> 'amount')::bigint AS amount, (item.value ->> 'due')::date AS due, item.value ->> 'status' AS status,
               (item.value ->> 'paid')::bigint AS paid, (item.value ->> 'paidOn')::date AS paid_on, item.value ->> 'accountRaw' AS account_raw,
               item.value ->> 'method' AS method, item.value ->> 'owner' AS owner_id, (item.value ->> 'deleted')::boolean AS deleted,
               (item.value ->> 'category')::uuid AS category_id, NULLIF(item.value ->> 'costCenter', '')::uuid AS cost_center_id,
               COALESCE(item.value ->> 'createdBy', c_actor) AS created_by, (item.value ->> 'createdAt')::timestamp with time zone AS created_at
          FROM pg_catalog.jsonb_array_elements(g.items) WITH ORDINALITY AS item(value, position)
         ORDER BY item.position
      LOOP
        v_number := v_number + 1;
        -- Conta: a citada no título; PDV sem conta segue a regra da C2 (dinheiro → caixa do PDV, resto →
        -- conta do cartão); sem nada, a conta padrão da empresa.
        v_account := NULLIF(v_accounts ->> COALESCE(v_item.account_raw, ''), '')::uuid;
        IF v_account IS NULL AND v_origin = 'pdv' THEN
          v_account := CASE WHEN v_item.method = 'dinheiro' THEN v_settings.pos_cash_account_id ELSE v_settings.pos_card_account_id END;
        END IF;
        v_account := COALESCE(v_account, v_default_account);
        SELECT d.description, d.competence_date, d.party_id INTO v_description, v_competence, v_party FROM public.fin_documents AS d WHERE d.id = v_doc_id;
        SELECT a.category_id, a.cost_center_id INTO v_category, v_cost_center FROM public.fin_allocations AS a WHERE a.document_id = v_doc_id AND a.line = 1;

        INSERT INTO public.fin_installments (id, tenant_id, company_id, document_id, number, due_date, amount_cents, status, paid_cents, expected_bank_account_id,
                                             payment_method, owner_id, cancelled_at, cancel_reason, legacy_source, created_at, created_by, updated_by)
        VALUES (v_item.rid, p_tenant_id, p_company_id, v_doc_id, v_number, v_item.due, v_item.amount,
                CASE WHEN v_item.status = 'cancelada' THEN 'cancelada' ELSE 'aberta' END, 0,
                NULLIF(v_accounts ->> COALESCE(v_item.account_raw, ''), '')::uuid, v_item.method, v_item.owner_id,
                CASE WHEN v_item.status = 'cancelada' THEN pg_catalog.now() END,
                CASE WHEN v_item.status = 'cancelada' THEN CASE WHEN v_item.deleted THEN 'Excluído no sistema antigo (migração F3)' ELSE 'Cancelado no sistema antigo (migração F3)' END END,
                'workspace', v_item.created_at, v_item.created_by, c_actor)
        ON CONFLICT (id) DO NOTHING;
        GET DIAGNOSTICS v_try = ROW_COUNT;
        v_new_installments := v_new_installments + v_try;

        IF v_item.status = 'cancelada' THEN
          -- Cancelamento (ledger-postings.ts cancellationEntries: [parcela, 'cancelamento', linha 0]).
          INSERT INTO public.fin_ledger_entries (id, tenant_id, company_id, basis, entry_date, amount_cents, category_id, cost_center_id, bank_account_id, party_id,
                                                 document_id, installment_id, source_kind, description, created_by)
          VALUES (dz23_private.deterministic_uuid(c_entry_info, ARRAY[v_item.rid::text, 'cancelamento', '0']), p_tenant_id, p_company_id, 'competencia', v_competence,
                  -v_sign * v_item.amount, v_category, v_cost_center, NULL, v_party, v_doc_id, v_item.rid, 'cancelamento',
                  pg_catalog.left('Parcela cancelada: ' || v_description, 300), c_actor)
          ON CONFLICT (id) DO NOTHING;
          IF v_item.deleted THEN
            v_warn := v_warn || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'finance', 'id', v_item.rid,
              'text', 'título excluído no sistema antigo; entrou como parcela cancelada'));
          END IF;
        ELSIF v_item.status IN ('paga', 'parcial') THEN
          -- A conta precisa estar aberta na data da baixa: abertura antecipada (saldo inicial continua o mesmo).
          UPDATE public.fin_bank_accounts AS a SET opening_date = v_item.paid_on, updated_by = c_actor
           WHERE a.tenant_id = p_tenant_id AND a.company_id = p_company_id AND a.id = v_account AND a.opening_date > v_item.paid_on;
          GET DIAGNOSTICS v_try = ROW_COUNT;
          IF v_try > 0 THEN
            v_warn := v_warn || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('resource', 'finance', 'id', v_item.rid,
              'text', 'a abertura da conta da baixa foi antecipada para ' || pg_catalog.to_char(v_item.paid_on, 'DD/MM/YYYY') || '; confira o saldo inicial'));
          END IF;
          v_settlement := dz23_private.deterministic_uuid(c_settlement_info, ARRAY[p_tenant_id, p_company_id, v_item.rid::text]);
          INSERT INTO public.fin_settlements (id, tenant_id, company_id, installment_id, kind, paid_on, bank_account_id, principal_cents, fine_cents, interest_cents,
                                              discount_cents, total_cents, method, source, source_ref, created_by)
          VALUES (v_settlement, p_tenant_id, p_company_id, v_item.rid, 'baixa', v_item.paid_on, v_account, v_item.paid, 0, 0, 0, v_item.paid,
                  COALESCE(v_item.method, 'outro'), 'migracao', v_item.rid::text, c_actor)
          ON CONFLICT (id) DO NOTHING;
          GET DIAGNOSTICS v_try = ROW_COUNT;
          v_new_settlements := v_new_settlements + v_try;
          -- Caixa do principal (ledger-postings.ts settlementEntries: [baixa, 'baixa_principal', 'caixa', linha 0]).
          INSERT INTO public.fin_ledger_entries (id, tenant_id, company_id, basis, entry_date, amount_cents, category_id, cost_center_id, bank_account_id, party_id,
                                                 document_id, installment_id, settlement_id, source_kind, description, created_by)
          VALUES (dz23_private.deterministic_uuid(c_entry_info, ARRAY[v_settlement::text, 'baixa_principal', 'caixa', '0']), p_tenant_id, p_company_id, 'caixa',
                  v_item.paid_on, v_sign * v_item.paid, v_category, v_cost_center, v_account, v_party, v_doc_id, v_item.rid, v_settlement, 'baixa_principal',
                  pg_catalog.left('Baixa: ' || v_description, 300), c_actor)
          ON CONFLICT (id) DO NOTHING;
        END IF;

        -- Vínculos antigos → parcela (o gatilho de cada tabela confere a origem do título).
        IF v_origin IN ('venda', 'contrato') THEN
          UPDATE public.sales_receivable_links AS l SET fin_installment_id = v_item.rid, updated_by = c_actor
           WHERE l.tenant_id = p_tenant_id AND l.company_id = p_company_id AND l.workspace_record_id = v_item.rid
             AND l.fin_installment_id IS NULL AND l.sale_id::text = v_origin_ref;
        ELSIF v_origin = 'comissao' THEN
          UPDATE public.commission_payouts AS p SET fin_installment_id = v_item.rid, updated_by = c_actor
           WHERE p.tenant_id = p_tenant_id AND p.company_id = p_company_id AND p.payable_record_id = v_item.rid
             AND p.fin_installment_id IS NULL AND p.id::text = v_origin_ref;
        ELSIF v_origin = 'pdv' THEN
          UPDATE public.pos_finance_ledger_entries AS e SET fin_installment_id = v_item.rid
           WHERE e.tenant_id = p_tenant_id AND e.company_id = p_company_id AND e.workspace_record_id = v_item.rid
             AND e.fin_installment_id IS NULL AND (e.sale_id::text || ':' || e.payment_index::text) = v_origin_ref;
        END IF;
      END LOOP;

      -- Situação do documento depois das baixas e a conferência adiada (rateio e parcelas somam o
      -- total) agora, dentro do bloco: se não fechar, o grupo inteiro vira erro_banco.
      SET CONSTRAINTS public.trg_fin_documents_balance, public.trg_fin_allocations_balance, public.trg_fin_installments_balance IMMEDIATE;
      SET CONSTRAINTS public.trg_fin_documents_balance, public.trg_fin_allocations_balance, public.trg_fin_installments_balance DEFERRED;

      UPDATE public.workspace_records AS w SET data = w.data || pg_catalog.jsonb_build_object('__migratedTo', 'fin_installments')
       WHERE w.tenant_id = p_tenant_id AND w.company_id = p_company_id AND w.resource = 'finance'
         AND w.id IN (SELECT (item.value ->> 'rid')::uuid FROM pg_catalog.jsonb_array_elements(g.items) AS item(value))
         AND (w.data ->> '__migratedTo') IS DISTINCT FROM 'fin_installments';
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_constraint = CONSTRAINT_NAME;
      v_not := v_not || (SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('resource', 'finance', 'id', rid.value #>> '{}', 'code', 'erro_banco',
          'reason', 'Erro de banco ao copiar (' || v_sqlstate || COALESCE(', ' || NULLIF(v_constraint, ''), '') || ').', 'sqlstate', v_sqlstate,
          'constraint', NULLIF(v_constraint, '')))
        FROM pg_catalog.jsonb_array_elements(v_ids) AS rid(value));
    END;
  END LOOP;

  -- 3.6 Avisos: um item por registro, motivo "Migrado, confira: …" (só para quem migrou).
  v_warn := COALESCE((
    SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('resource', w.resource, 'id', w.id, 'code', 'aviso',
             'reason', 'Migrado, confira: ' || w.texts || '.') ORDER BY w.resource, w.id)
      FROM (SELECT x.value ->> 'resource' AS resource, x.value ->> 'id' AS id, pg_catalog.string_agg(DISTINCT x.value ->> 'text', '; ') AS texts
              FROM pg_catalog.jsonb_array_elements(v_warn) AS x(value)
             WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.jsonb_array_elements(v_not) AS n(value)
                                WHERE n.value ->> 'resource' = x.value ->> 'resource' AND n.value ->> 'id' = x.value ->> 'id')
             GROUP BY 1, 2) AS w), '[]'::jsonb);

  -- 3.7 Contagens: o total copiado do legado nesta empresa (igual em toda execução).
  v_counts := pg_catalog.jsonb_build_object(
    'documents', (SELECT pg_catalog.count(*) FROM public.fin_documents AS d WHERE d.tenant_id = p_tenant_id AND d.company_id = p_company_id AND d.legacy_source = 'workspace'),
    'installments', (SELECT pg_catalog.count(*) FROM public.fin_installments AS i WHERE i.tenant_id = p_tenant_id AND i.company_id = p_company_id AND i.legacy_source = 'workspace'),
    'settlements', (SELECT pg_catalog.count(*) FROM public.fin_settlements AS s WHERE s.tenant_id = p_tenant_id AND s.company_id = p_company_id AND s.source = 'migracao' AND s.kind = 'baixa'),
    'categories', (SELECT pg_catalog.count(*) FROM public.fin_categories AS c WHERE c.tenant_id = p_tenant_id AND c.company_id = p_company_id AND c.legacy_source = 'workspace'),
    'costCenters', (SELECT pg_catalog.count(*) FROM public.fin_cost_centers AS c WHERE c.tenant_id = p_tenant_id AND c.company_id = p_company_id AND c.legacy_source = 'workspace'),
    'bankAccounts', (SELECT pg_catalog.count(*) FROM public.fin_bank_accounts AS a WHERE a.tenant_id = p_tenant_id AND a.company_id = p_company_id AND a.legacy_source = 'workspace'),
    'source', v_source,
    'unchanged', v_unchanged);

  IF v_new_documents + v_new_installments + v_new_settlements > 0 THEN
    INSERT INTO public.audit_trail (tenant_id, company_id, actor_id, actor_kind, action, resource, record_id, summary, changes)
    VALUES (p_tenant_id, p_company_id, c_actor, 'system', 'finance.legacy.migrate', 'fin_documents', NULL,
            pg_catalog.left(pg_catalog.format('Financeiro antigo copiado para o razão: %s títulos, %s parcelas e %s baixas novos; %s não migrados.',
              v_new_documents, v_new_installments, v_new_settlements, pg_catalog.jsonb_array_length(v_not)), 500),
            pg_catalog.jsonb_build_object('after', v_counts, 'migration', '20261203001000'));
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'tenantId', p_tenant_id,
    'companyId', p_company_id,
    'migration', '20261203001000',
    'counts', v_counts || pg_catalog.jsonb_build_object('migratedNow', v_new_installments),
    'notMigrated', v_not || v_warn,
    'warnings', v_warn);
END;
$sync$;
ALTER FUNCTION dz23_private.f3_sync_legacy_finance(text, text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f3_sync_legacy_finance(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION dz23_private.f3_sync_legacy_finance(text, text) FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT EXECUTE ON FUNCTION dz23_private.f3_sync_legacy_finance(text, text) TO dz23_migrator;

-- ------------------------------------------------------------------------------------------------
-- 3b. Gravação do relatório de uma empresa (esta migração e a C5 usam a mesma): contagens, lista do que
--     não migrou e avisos em legacy_migration_reports (migration = '20261203001000'). Aviso de uma
--     execução anterior que a nova não repete (ex.: abertura de conta antecipada, que só acontece na
--     primeira) continua na lista. Devolve quantos itens 'erro_banco' a execução teve.
-- ------------------------------------------------------------------------------------------------
CREATE FUNCTION dz23_private.f3_c3_write_report(p_tenant_id text, p_company_id text, p_result jsonb) RETURNS integer
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $report$
DECLARE
  v_new jsonb := CASE WHEN pg_catalog.jsonb_typeof(p_result -> 'notMigrated') = 'array' THEN p_result -> 'notMigrated' ELSE '[]'::jsonb END;
  v_old jsonb;
  v_list jsonb;
BEGIN
  SELECT report.not_migrated INTO v_old FROM public.legacy_migration_reports AS report
   WHERE report.tenant_id = p_tenant_id AND report.company_id = p_company_id AND report.migration = '20261203001000';
  v_list := v_new || COALESCE((
    SELECT pg_catalog.jsonb_agg(old.value)
      FROM pg_catalog.jsonb_array_elements(COALESCE(v_old, '[]'::jsonb)) AS old(value)
     WHERE old.value ->> 'code' = 'aviso'
       AND NOT EXISTS (SELECT 1 FROM pg_catalog.jsonb_array_elements(v_new) AS fresh(value)
                        WHERE fresh.value ->> 'resource' = old.value ->> 'resource' AND fresh.value ->> 'id' = old.value ->> 'id')), '[]'::jsonb);
  INSERT INTO public.legacy_migration_reports AS report (tenant_id, company_id, migration, counts, not_migrated, not_migrated_count, warnings,
                                                        created_by, updated_by)
  VALUES (p_tenant_id, p_company_id, '20261203001000', COALESCE(p_result -> 'counts', '{}'::jsonb), v_list, pg_catalog.jsonb_array_length(v_list),
          COALESCE((SELECT pg_catalog.jsonb_agg(item.value) FROM pg_catalog.jsonb_array_elements(v_list) AS item(value) WHERE item.value ->> 'code' = 'aviso'), '[]'::jsonb),
          'sistema:migracao-f3-c3', 'sistema:migracao-f3-c3')
  ON CONFLICT (tenant_id, company_id, migration) DO UPDATE
    SET counts = EXCLUDED.counts, not_migrated = EXCLUDED.not_migrated, not_migrated_count = EXCLUDED.not_migrated_count,
        warnings = EXCLUDED.warnings, updated_at = pg_catalog.now(), updated_by = EXCLUDED.updated_by;
  RETURN (SELECT pg_catalog.count(*)::integer FROM pg_catalog.jsonb_array_elements(v_new) AS item(value) WHERE item.value ->> 'code' = 'erro_banco');
END;
$report$;
ALTER FUNCTION dz23_private.f3_c3_write_report(text, text, jsonb) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f3_c3_write_report(text, text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION dz23_private.f3_c3_write_report(text, text, jsonb) FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;

-- ------------------------------------------------------------------------------------------------
-- 4. Cópia de todas as empresas com registro antigo do financeiro, gravando o relatório. O gatilho de
--    atividade fica desligado só aqui (a marca __migratedTo não é edição de usuário).
-- ------------------------------------------------------------------------------------------------
ALTER TABLE public.workspace_records DISABLE TRIGGER trg_workspace_activity;
DO $f3c3_run$
DECLARE
  scope record;
  v_result jsonb;
  v_errors integer;
  v_failed text[] := ARRAY[]::text[];
BEGIN
  FOR scope IN
    SELECT DISTINCT w.tenant_id, w.company_id FROM public.workspace_records AS w
     WHERE w.resource IN ('finance', 'finance-categories', 'finance-cost-centers')
     ORDER BY w.tenant_id, w.company_id
  LOOP
    v_result := dz23_private.f3_sync_legacy_finance(scope.tenant_id, scope.company_id);
    -- Relatório: o mesmo que a C5 grava ao chamar de novo; 'erro_banco' derruba a migração inteira.
    v_errors := dz23_private.f3_c3_write_report(scope.tenant_id, scope.company_id, v_result);
    IF v_errors > 0 THEN
      v_failed := v_failed || pg_catalog.format('%s/%s: %s', scope.tenant_id, scope.company_id, v_errors);
    END IF;
  END LOOP;
  IF pg_catalog.cardinality(v_failed) > 0 THEN
    RAISE EXCEPTION 'DZ23_F3_MIGRA_FINANCEIRO_LEGADO_DB_ERRORS' USING ERRCODE = '23514',
      DETAIL = 'Títulos antigos com erro de banco na cópia (empresa: quantidade): ' || pg_catalog.array_to_string(v_failed, '; '),
      HINT = 'Nada desta migração foi gravado. Rode SELECT dz23_private.f3_sync_legacy_finance(inquilino, empresa) como dz23_migrator numa transação desfeita para ver a lista (id, SQLSTATE, restrição), corrija o registro antigo e rode as migrações de novo.';
  END IF;
  -- A marca enfileira o gatilho adiado de estoque (só confere e sai); com evento pendente o ALTER TABLE
  -- abaixo é recusado (55006): dispara agora e volta a adiar na conferência final.
  SET CONSTRAINTS public.trg_product_stock_ledger IMMEDIATE;
END
$f3c3_run$;
ALTER TABLE public.workspace_records ENABLE TRIGGER trg_workspace_activity;

-- ------------------------------------------------------------------------------------------------
-- 5. Conferência final (falha fechada).
-- ------------------------------------------------------------------------------------------------
DO $f3c3_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_function pg_catalog.regprocedure;
  v_role text;
  v_name text;
BEGIN
  SET CONSTRAINTS public.trg_product_stock_ledger DEFERRED;
  FOREACH v_function IN ARRAY ARRAY[
    'dz23_private.f3_c3_date(jsonb)',
    'dz23_private.f3_c3_cents(jsonb)',
    'dz23_private.f3_c3_method(text)',
    'dz23_private.f3_c3_category(text, text, uuid, text, text, uuid, text)',
    'dz23_private.f3_c3_write_report(text, text, jsonb)',
    'dz23_private.f3_sync_legacy_finance(text, text)'
  ]::pg_catalog.regprocedure[] LOOP
    PERFORM 1 FROM pg_catalog.pg_proc AS p
     WHERE p.oid = v_function AND p.proowner = v_migrator
       AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig);
    IF NOT FOUND THEN
      RAISE EXCEPTION 'DZ23_F3_MIGRA_FINANCEIRO_LEGADO_FUNCTION_UNSAFE:%', v_function;
    END IF;
    PERFORM 1 FROM pg_catalog.pg_proc AS p
     WHERE p.oid = v_function
       AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0));
    IF FOUND THEN
      RAISE EXCEPTION 'DZ23_F3_MIGRA_FINANCEIRO_LEGADO_FUNCTION_EXPOSED:%:PUBLIC', v_function;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_function_privilege(v_role, v_function, 'EXECUTE') THEN
        RAISE EXCEPTION 'DZ23_F3_MIGRA_FINANCEIRO_LEGADO_FUNCTION_EXPOSED:%:%', v_function, v_role;
      END IF;
    END LOOP;
  END LOOP;
  -- Só a de entrada é SECURITY DEFINER; não lê variável de sessão.
  PERFORM 1 FROM pg_catalog.pg_proc AS p
   WHERE p.oid = 'dz23_private.f3_sync_legacy_finance(text, text)'::pg_catalog.regprocedure AND p.prosecdef
     AND pg_catalog.strpos(p.prosrc, 'current_setting') = 0;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'DZ23_F3_MIGRA_FINANCEIRO_LEGADO_FUNCTION_UNSAFE:%', 'f3_sync_legacy_finance sem SECURITY DEFINER';
  END IF;
  PERFORM 1 FROM pg_catalog.pg_proc AS p
   WHERE p.oid IN ('dz23_private.f3_c3_date(jsonb)'::pg_catalog.regprocedure, 'dz23_private.f3_c3_cents(jsonb)'::pg_catalog.regprocedure,
                   'dz23_private.f3_c3_method(text)'::pg_catalog.regprocedure,
                   'dz23_private.f3_c3_category(text, text, uuid, text, text, uuid, text)'::pg_catalog.regprocedure,
                   'dz23_private.f3_c3_write_report(text, text, jsonb)'::pg_catalog.regprocedure)
     AND p.prosecdef;
  IF FOUND THEN
    RAISE EXCEPTION 'DZ23_F3_MIGRA_FINANCEIRO_LEGADO_FUNCTION_UNSAFE:%', 'apoio com SECURITY DEFINER';
  END IF;

  -- O relatório continua com RLS forçado (o app só lê o da própria empresa).
  PERFORM 1 FROM pg_catalog.pg_class AS c
   WHERE c.oid = 'public.legacy_migration_reports'::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'DZ23_F3_MIGRA_FINANCEIRO_LEGADO_RLS_MISSING:%', 'legacy_migration_reports';
  END IF;

  PERFORM 1 FROM pg_catalog.pg_trigger AS t
   WHERE t.tgrelid = 'public.workspace_records'::pg_catalog.regclass AND t.tgname = 'trg_workspace_activity' AND t.tgenabled = 'O';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'DZ23_F3_MIGRA_FINANCEIRO_LEGADO_ACTIVITY_TRIGGER_OFF';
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
    RAISE EXCEPTION 'DZ23_F3_MIGRA_FINANCEIRO_LEGADO_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f3c3_check$;

SET LOCAL search_path TO DEFAULT;
