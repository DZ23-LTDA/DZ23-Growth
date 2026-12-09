-- F3-C5: corte do financeiro ANTIGO de workspace_records (finance, finance-categories, finance-cost-centers).
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Nada antigo é apagado: o legado
-- fica onde está, só para de ser lido e gravado (as rotas antigas respondem 410 RESOURCE_MOVED; o banco
-- recusa gravação). Não cria tabela.
--
-- O que faz, nesta ordem:
--   1. Última sincronização (C3): dz23_private.f3_sync_legacy_finance para toda empresa com registro antigo
--      do financeiro, gravando o relatório da C3 (dz23_private.f3_c3_write_report, migration '20261203001000').
--      Traz o que mudou no legado depois da 20261203001000. Erro de banco num título derruba a migração
--      inteira (como na C3). O gatilho de atividade fica desligado só durante a cópia (a marca __migratedTo
--      não é edição de usuário) e o gatilho adiado de estoque dispara antes de religar (55006).
--   2. Gatilho trg_workspace_records_cut_legacy_finance: INSERT, UPDATE e DELETE desses três recursos (inclusive
--      trocar o recurso de/para um deles) são recusados com WORKSPACE_RESOURCE_MOVED (42501) para todo papel
--      de execução (dz23_app, agendador, workers). Só o migrador (dz23_migrator ou superusuário) passa: é ele
--      que grava a marca __migratedTo (de dentro da função SECURITY DEFINER da C3), a limpeza da LGPD (H1,
--      funções SECURITY DEFINER do migrador) e as reversões. Exceção única do app, igual à da F2-I3: a remoção
--      lógica (só deleted_at) de linha de DEMONSTRAÇÃO (__demo) de lote carregado antes da F3.
--   3. Categoria, centro de custo e conta da venda e do contrato ligados às tabelas novas por FK COMPOSTA:
--      sales_documents / sales_contracts (finance_category_id, cost_center_id, bank_account_id) viram uuid
--      e ganham FK (tenant_id, company_id, <campo>) → fin_categories / fin_cost_centers / fin_bank_accounts
--      (tenant_id, company_id, id). Antes, o id que não serve (fora do formato uuid, ou que não existe nos
--      cadastros do razão DESTA empresa — a C3 copiou categoria, centro e conta com o MESMO id) vira NULL e
--      entra no relatório desta migração, um item por documento com o valor antigo. Ordem: tipo uuid (o que
--      não é uuid vira NULL na conversão), FK NOT VALID, limpeza dos órfãos (gatilhos de usuário desligados
--      só nessa limpeza: é manutenção, não edição — a guarda de venda travada recusaria), VALIDATE.
--      As restrições de texto que mediam esses campos (sales_documents_reference_check,
--      sales_contracts_text_check) são recriadas sem eles (uuid tem tamanho fixo).
--   4. Vínculo obrigatório com o razão: sales_receivable_links.fin_installment_id e
--      commission_payouts.fin_installment_id ganham CHECK (fin_installment_id IS NOT NULL) — vale para todo
--      vínculo novo (a origem agora é sempre o razão). O vínculo ANTIGO cujo título não migrou (o motivo está
--      no relatório da C3) continua só com o registro antigo: ele entra no relatório desta migração e a
--      restrição fica NOT VALID enquanto houver um; sem nenhum, ela é validada aqui mesmo.
--   5. Relatório (public.legacy_migration_reports, migration '20261203001900', só para empresa com item) e um
--      evento 'finance.legacy.cut' por empresa na audit_trail, na mesma transação.
--
-- Funções: dz23_private.f3_c5_refuse_legacy_finance() (gatilho, sem SECURITY DEFINER, dono dz23_migrator,
-- search_path fixo, sem EXECUTE para ninguém além do dono). Conferência final (falha fechada): gatilhos,
-- FKs validadas, restrições, tipos, RLS forçado das tabelas tocadas e o dono (proowner) de TODA função
-- SECURITY DEFINER dos esquemas da aplicação.
-- lock_timeout curto: ALTER TABLE pega trava exclusiva; com fila de bloqueio, falha rápido em vez de parar a API.
-- Reversão manual: scripts/down/20261203001900_f3_corte_financeiro_legado.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3c5_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_CORTE_FINANCEIRO_LEGADO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.workspace_records', 'public.fin_categories', 'public.fin_cost_centers', 'public.fin_bank_accounts',
    'public.fin_installments', 'public.sales_documents', 'public.sales_contracts', 'public.sales_receivable_links', 'public.commission_payouts',
    'public.legacy_migration_reports', 'public.audit_trail'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F3_CORTE_FINANCEIRO_LEGADO_DEPENDENCY_MISSING:%', dependency
        USING HINT = 'As migrações até a 20261203001805 precisam estar aplicadas.';
    END IF;
  END LOOP;
  IF pg_catalog.to_regprocedure('dz23_private.f3_sync_legacy_finance(text, text)') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.f3_c3_write_report(text, text, jsonb)') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_CORTE_FINANCEIRO_LEGADO_DEPENDENCY_MISSING:%', 'dz23_private.f3_sync_legacy_finance'
      USING HINT = 'A 20261203001000_f3_migra_financeiro_legado.sql (F3-C3) precisa estar aplicada.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute AS a
                  WHERE a.attrelid = 'public.sales_receivable_links'::pg_catalog.regclass AND a.attname = 'fin_installment_id' AND NOT a.attisdropped)
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute AS a
                     WHERE a.attrelid = 'public.commission_payouts'::pg_catalog.regclass AND a.attname = 'fin_installment_id' AND NOT a.attisdropped) THEN
    RAISE EXCEPTION 'DZ23_F3_CORTE_FINANCEIRO_LEGADO_DEPENDENCY_MISSING:%', 'fin_installment_id (C1 000800, C2 000900)';
  END IF;
  -- A coluna ainda é texto: esta migração não rodou pela metade nem foi aplicada antes.
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_attribute AS a
              WHERE a.attrelid IN ('public.sales_documents'::pg_catalog.regclass, 'public.sales_contracts'::pg_catalog.regclass)
                AND a.attname IN ('finance_category_id', 'cost_center_id', 'bank_account_id') AND NOT a.attisdropped
                AND a.atttypid <> 'text'::pg_catalog.regtype) THEN
    RAISE EXCEPTION 'DZ23_F3_CORTE_FINANCEIRO_LEGADO_ALREADY_APPLIED'
      USING HINT = 'As referências do financeiro da venda já não são texto: confira schema_migrations.';
  END IF;
END
$f3c5_role$;

-- Trava das tabelas que mudam de forma, na ordem de sempre (venda, contrato, vínculos), para não haver
-- gravação no meio da limpeza.
LOCK TABLE public.sales_documents, public.sales_contracts, public.sales_receivable_links, public.commission_payouts IN SHARE ROW EXCLUSIVE MODE;

-- ------------------------------------------------------------------------------------------------
-- 1. Última sincronização do legado (C3), com o relatório da C3.
-- ------------------------------------------------------------------------------------------------
ALTER TABLE public.workspace_records DISABLE TRIGGER trg_workspace_activity;
DO $f3c5_sync$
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
    v_errors := dz23_private.f3_c3_write_report(scope.tenant_id, scope.company_id, v_result);
    IF v_errors > 0 THEN
      v_failed := v_failed || pg_catalog.format('%s/%s: %s', scope.tenant_id, scope.company_id, v_errors);
    END IF;
  END LOOP;
  IF pg_catalog.cardinality(v_failed) > 0 THEN
    RAISE EXCEPTION 'DZ23_F3_CORTE_FINANCEIRO_LEGADO_SYNC_DB_ERRORS' USING ERRCODE = '23514',
      DETAIL = 'Títulos antigos com erro de banco na última cópia (empresa: quantidade): ' || pg_catalog.array_to_string(v_failed, '; '),
      HINT = 'Nada desta migração foi gravado. Rode SELECT dz23_private.f3_sync_legacy_finance(inquilino, empresa) como dz23_migrator numa transação desfeita para ver a lista, corrija o registro antigo e rode as migrações de novo.';
  END IF;
  -- A marca enfileira o gatilho adiado de estoque (só confere e sai); com evento pendente o ALTER TABLE
  -- abaixo é recusado (55006): dispara agora e volta a adiar na conferência final.
  SET CONSTRAINTS public.trg_product_stock_ledger IMMEDIATE;
END
$f3c5_sync$;
ALTER TABLE public.workspace_records ENABLE TRIGGER trg_workspace_activity;

-- ------------------------------------------------------------------------------------------------
-- 2. O banco recusa gravação do financeiro antigo (menos para o migrador).
-- ------------------------------------------------------------------------------------------------
CREATE FUNCTION dz23_private.f3_c5_refuse_legacy_finance() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $refuse$
DECLARE
  v_legacy CONSTANT text[] := ARRAY['finance', 'finance-categories', 'finance-cost-centers'];
  v_resource text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF NOT (OLD.resource = ANY (v_legacy)) THEN
      RETURN OLD;
    END IF;
    v_resource := OLD.resource;
  ELSIF NEW.resource = ANY (v_legacy) THEN
    v_resource := NEW.resource;
  ELSIF TG_OP = 'UPDATE' AND OLD.resource = ANY (v_legacy) THEN
    v_resource := OLD.resource;
  ELSE
    RETURN NEW;
  END IF;
  -- Só o migrador (manutenção, reversão, a marca __migratedTo da C3 e a limpeza da LGPD, que roda por
  -- funções SECURITY DEFINER do migrador) grava ou apaga no legado do financeiro.
  IF CURRENT_USER = 'dz23_migrator' OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles AS r WHERE r.rolname = CURRENT_USER AND r.rolsuper) THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;
  -- Única exceção do app (igual à da F2-I3): tirar (remoção lógica) uma linha de DEMONSTRAÇÃO de um lote
  -- carregado antes da F3 (DELETE /api/demo-data) — só deleted_at muda; o conteúdo fica. Apagar de vez, nunca.
  IF TG_OP = 'UPDATE' AND NEW.resource = OLD.resource AND NEW.data = OLD.data
     AND OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL
     AND (OLD.data -> '__demo') = 'true'::jsonb THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING
    ERRCODE = '42501',
    MESSAGE = 'WORKSPACE_RESOURCE_MOVED',
    DETAIL = 'O recurso ' || v_resource || ' saiu de workspace_records na F3 (financeiro no razão).',
    HINT = CASE v_resource
      WHEN 'finance' THEN 'Use /api/finance/titles.'
      WHEN 'finance-categories' THEN 'Use /api/finance/categories.'
      ELSE 'Use /api/finance/cost-centers.' END;
END;
$refuse$;
ALTER FUNCTION dz23_private.f3_c5_refuse_legacy_finance() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f3_c5_refuse_legacy_finance() FROM PUBLIC;

-- O nome ordena ANTES dos outros gatilhos BEFORE da tabela (finance_party_alive, moved_resources, search_text): os
-- BEFORE do mesmo evento rodam por nome, e a resposta do corte vem primeiro (não a guarda antiga da pessoa).
CREATE TRIGGER trg_workspace_records_cut_legacy_finance BEFORE INSERT OR UPDATE OR DELETE ON public.workspace_records
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f3_c5_refuse_legacy_finance();

-- ------------------------------------------------------------------------------------------------
-- 3. Venda e contrato → cadastros do razão por FK composta.
-- ------------------------------------------------------------------------------------------------

-- 3a. Os ids que não servem, com o valor antigo, ANTES de mexer (vão para o relatório).
CREATE TEMPORARY TABLE f3c5_orphans (
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    resource text NOT NULL,
    id uuid NOT NULL,
    field text NOT NULL,
    old_value text NOT NULL
) ON COMMIT DROP;

INSERT INTO f3c5_orphans (tenant_id, company_id, resource, id, field, old_value)
SELECT source.tenant_id, source.company_id, source.resource, source.id, ref.field, ref.value
  FROM (
    SELECT 'sales_documents'::text AS resource, d.tenant_id, d.company_id, d.id, d.finance_category_id, d.cost_center_id, d.bank_account_id
      FROM public.sales_documents AS d
    UNION ALL
    SELECT 'sales_contracts'::text, c.tenant_id, c.company_id, c.id, c.finance_category_id, c.cost_center_id, c.bank_account_id
      FROM public.sales_contracts AS c
  ) AS source
  CROSS JOIN LATERAL (VALUES ('finance_category_id', source.finance_category_id),
                             ('cost_center_id', source.cost_center_id),
                             ('bank_account_id', source.bank_account_id)) AS ref(field, value)
 WHERE ref.value IS NOT NULL
   AND NOT (
     ref.value ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     AND CASE ref.field
       WHEN 'finance_category_id' THEN EXISTS (SELECT 1 FROM public.fin_categories AS t
                                                WHERE t.tenant_id = source.tenant_id AND t.company_id = source.company_id AND t.id = ref.value::uuid)
       WHEN 'cost_center_id' THEN EXISTS (SELECT 1 FROM public.fin_cost_centers AS t
                                           WHERE t.tenant_id = source.tenant_id AND t.company_id = source.company_id AND t.id = ref.value::uuid)
       ELSE EXISTS (SELECT 1 FROM public.fin_bank_accounts AS t
                     WHERE t.tenant_id = source.tenant_id AND t.company_id = source.company_id AND t.id = ref.value::uuid)
     END);

-- 3b. Tipo uuid. As restrições de tamanho de texto desses campos saem antes (uuid tem tamanho fixo) e voltam
--     sem eles. O que não é uuid vira NULL na própria conversão (já está em f3c5_orphans).
ALTER TABLE public.sales_documents DROP CONSTRAINT sales_documents_reference_check;
ALTER TABLE public.sales_contracts DROP CONSTRAINT sales_contracts_text_check;

ALTER TABLE public.sales_documents
  ALTER COLUMN finance_category_id TYPE uuid
    USING (CASE WHEN finance_category_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN finance_category_id::uuid END),
  ALTER COLUMN cost_center_id TYPE uuid
    USING (CASE WHEN cost_center_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN cost_center_id::uuid END),
  ALTER COLUMN bank_account_id TYPE uuid
    USING (CASE WHEN bank_account_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN bank_account_id::uuid END);
ALTER TABLE public.sales_contracts
  ALTER COLUMN finance_category_id TYPE uuid
    USING (CASE WHEN finance_category_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN finance_category_id::uuid END),
  ALTER COLUMN cost_center_id TYPE uuid
    USING (CASE WHEN cost_center_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN cost_center_id::uuid END),
  ALTER COLUMN bank_account_id TYPE uuid
    USING (CASE WHEN bank_account_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN bank_account_id::uuid END);

ALTER TABLE public.sales_documents
  ADD CONSTRAINT sales_documents_reference_check CHECK (
    ((pg_catalog.char_length(owner_id) >= 1) AND (pg_catalog.char_length(owner_id) <= 200))
    AND ((approved_discount_by IS NULL) OR ((pg_catalog.char_length(approved_discount_by) >= 1) AND (pg_catalog.char_length(approved_discount_by) <= 200))));
ALTER TABLE public.sales_contracts
  ADD CONSTRAINT sales_contracts_text_check CHECK (
    (pg_catalog.char_length(pg_catalog.btrim(owner_id)) >= 1) AND (pg_catalog.char_length(owner_id) <= 200)
    AND (pg_catalog.char_length(COALESCE(notes, ''::text)) <= 10000));

-- 3c. FK composta NOT VALID: vale já para toda gravação nova; as linhas antigas são conferidas no VALIDATE.
ALTER TABLE public.sales_documents
  ADD CONSTRAINT sales_documents_finance_category_fkey FOREIGN KEY (tenant_id, company_id, finance_category_id)
    REFERENCES public.fin_categories (tenant_id, company_id, id) NOT VALID,
  ADD CONSTRAINT sales_documents_cost_center_fkey FOREIGN KEY (tenant_id, company_id, cost_center_id)
    REFERENCES public.fin_cost_centers (tenant_id, company_id, id) NOT VALID,
  ADD CONSTRAINT sales_documents_bank_account_fkey FOREIGN KEY (tenant_id, company_id, bank_account_id)
    REFERENCES public.fin_bank_accounts (tenant_id, company_id, id) NOT VALID;
ALTER TABLE public.sales_contracts
  ADD CONSTRAINT sales_contracts_finance_category_fkey FOREIGN KEY (tenant_id, company_id, finance_category_id)
    REFERENCES public.fin_categories (tenant_id, company_id, id) NOT VALID,
  ADD CONSTRAINT sales_contracts_cost_center_fkey FOREIGN KEY (tenant_id, company_id, cost_center_id)
    REFERENCES public.fin_cost_centers (tenant_id, company_id, id) NOT VALID,
  ADD CONSTRAINT sales_contracts_bank_account_fkey FOREIGN KEY (tenant_id, company_id, bank_account_id)
    REFERENCES public.fin_bank_accounts (tenant_id, company_id, id) NOT VALID;

-- 3d. Órfãos (uuid que não é cadastro desta empresa) → NULL. Os gatilhos de usuário (guarda de venda travada,
--     texto de busca, conciliação adiada) ficam desligados só nesta limpeza: é manutenção, não edição.
ALTER TABLE public.sales_documents DISABLE TRIGGER USER;
UPDATE public.sales_documents AS d
   SET finance_category_id = CASE WHEN EXISTS (SELECT 1 FROM f3c5_orphans AS o WHERE o.resource = 'sales_documents' AND o.id = d.id AND o.field = 'finance_category_id')
                                  THEN NULL ELSE d.finance_category_id END,
       cost_center_id = CASE WHEN EXISTS (SELECT 1 FROM f3c5_orphans AS o WHERE o.resource = 'sales_documents' AND o.id = d.id AND o.field = 'cost_center_id')
                             THEN NULL ELSE d.cost_center_id END,
       bank_account_id = CASE WHEN EXISTS (SELECT 1 FROM f3c5_orphans AS o WHERE o.resource = 'sales_documents' AND o.id = d.id AND o.field = 'bank_account_id')
                              THEN NULL ELSE d.bank_account_id END
 WHERE d.id IN (SELECT o.id FROM f3c5_orphans AS o WHERE o.resource = 'sales_documents');
ALTER TABLE public.sales_documents ENABLE TRIGGER USER;

ALTER TABLE public.sales_contracts DISABLE TRIGGER USER;
UPDATE public.sales_contracts AS c
   SET finance_category_id = CASE WHEN EXISTS (SELECT 1 FROM f3c5_orphans AS o WHERE o.resource = 'sales_contracts' AND o.id = c.id AND o.field = 'finance_category_id')
                                  THEN NULL ELSE c.finance_category_id END,
       cost_center_id = CASE WHEN EXISTS (SELECT 1 FROM f3c5_orphans AS o WHERE o.resource = 'sales_contracts' AND o.id = c.id AND o.field = 'cost_center_id')
                             THEN NULL ELSE c.cost_center_id END,
       bank_account_id = CASE WHEN EXISTS (SELECT 1 FROM f3c5_orphans AS o WHERE o.resource = 'sales_contracts' AND o.id = c.id AND o.field = 'bank_account_id')
                              THEN NULL ELSE c.bank_account_id END
 WHERE c.id IN (SELECT o.id FROM f3c5_orphans AS o WHERE o.resource = 'sales_contracts');
ALTER TABLE public.sales_contracts ENABLE TRIGGER USER;

-- 3e. VALIDATE: com os órfãos limpos, toda linha antiga confere.
ALTER TABLE public.sales_documents VALIDATE CONSTRAINT sales_documents_finance_category_fkey;
ALTER TABLE public.sales_documents VALIDATE CONSTRAINT sales_documents_cost_center_fkey;
ALTER TABLE public.sales_documents VALIDATE CONSTRAINT sales_documents_bank_account_fkey;
ALTER TABLE public.sales_contracts VALIDATE CONSTRAINT sales_contracts_finance_category_fkey;
ALTER TABLE public.sales_contracts VALIDATE CONSTRAINT sales_contracts_cost_center_fkey;
ALTER TABLE public.sales_contracts VALIDATE CONSTRAINT sales_contracts_bank_account_fkey;

-- ------------------------------------------------------------------------------------------------
-- 4. Vínculo com o razão obrigatório (o antigo sem título migrado fica, listado no relatório).
-- ------------------------------------------------------------------------------------------------
ALTER TABLE public.sales_receivable_links
  ADD CONSTRAINT sales_receivable_links_fin_installment_required CHECK (fin_installment_id IS NOT NULL) NOT VALID;
ALTER TABLE public.commission_payouts
  ADD CONSTRAINT commission_payouts_fin_installment_required CHECK (fin_installment_id IS NOT NULL) NOT VALID;

-- A conferência "sobrou vínculo sem parcela?" é à prova de RLS (trava exclusiva + NO FORCE + row_security off):
-- "nenhum" não mente, e só então a restrição é validada.
DO $f3c5_links$
DECLARE
  v_links_left boolean;
  v_payouts_left boolean;
BEGIN
  LOCK TABLE public.sales_receivable_links IN ACCESS EXCLUSIVE MODE;
  LOCK TABLE public.commission_payouts IN ACCESS EXCLUSIVE MODE;
  ALTER TABLE public.sales_receivable_links NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE public.commission_payouts NO FORCE ROW LEVEL SECURITY;
  PERFORM pg_catalog.set_config('row_security', 'off', true);
  v_links_left := EXISTS (SELECT 1 FROM public.sales_receivable_links AS l WHERE l.fin_installment_id IS NULL);
  v_payouts_left := EXISTS (SELECT 1 FROM public.commission_payouts AS p WHERE p.fin_installment_id IS NULL);
  SET LOCAL row_security TO DEFAULT;
  ALTER TABLE public.sales_receivable_links FORCE ROW LEVEL SECURITY;
  ALTER TABLE public.commission_payouts FORCE ROW LEVEL SECURITY;
  IF NOT v_links_left THEN
    ALTER TABLE public.sales_receivable_links VALIDATE CONSTRAINT sales_receivable_links_fin_installment_required;
  END IF;
  IF NOT v_payouts_left THEN
    ALTER TABLE public.commission_payouts VALIDATE CONSTRAINT commission_payouts_fin_installment_required;
  END IF;
END
$f3c5_links$;

-- ------------------------------------------------------------------------------------------------
-- 5. Relatório e trilha, por empresa (só onde há item).
-- ------------------------------------------------------------------------------------------------
DO $f3c5_report$
DECLARE
  scope record;
  v_items jsonb;
  v_counts jsonb;
  c_actor CONSTANT text := 'sistema:migracao-f3-c5';
BEGIN
  FOR scope IN
    SELECT DISTINCT s.tenant_id, s.company_id FROM (
      SELECT o.tenant_id, o.company_id FROM f3c5_orphans AS o
      UNION SELECT l.tenant_id, l.company_id FROM public.sales_receivable_links AS l WHERE l.fin_installment_id IS NULL
      UNION SELECT p.tenant_id, p.company_id FROM public.commission_payouts AS p WHERE p.fin_installment_id IS NULL
    ) AS s
    ORDER BY s.tenant_id, s.company_id
  LOOP
    WITH documents AS (
      SELECT o.resource, o.id,
             pg_catalog.string_agg(pg_catalog.format('%s "%s"',
               CASE o.field WHEN 'finance_category_id' THEN 'a categoria financeira' WHEN 'cost_center_id' THEN 'o centro de custo' ELSE 'a conta bancária' END,
               pg_catalog.left(o.old_value, 60)), ', ' ORDER BY o.field) AS fields
        FROM f3c5_orphans AS o
       WHERE o.tenant_id = scope.tenant_id AND o.company_id = scope.company_id
       GROUP BY o.resource, o.id
    ), items AS (
      SELECT d.resource, d.id::text AS id,
             pg_catalog.format('Migrado, confira: %s %s não existe no financeiro novo desta empresa; o campo ficou em branco. Escolha de novo no cadastro.',
               CASE d.resource WHEN 'sales_documents' THEN 'no documento de venda,' ELSE 'no contrato,' END, d.fields) AS reason
        FROM documents AS d
      UNION ALL
      SELECT 'sales_receivable_links', l.id::text,
             'O título antigo desta parcela de venda não veio para o razão (o motivo está na lista do financeiro antigo); o vínculo ficou só com o registro antigo. Lance a parcela no Financeiro se ela ainda estiver em aberto.'
        FROM public.sales_receivable_links AS l
       WHERE l.tenant_id = scope.tenant_id AND l.company_id = scope.company_id AND l.fin_installment_id IS NULL
      UNION ALL
      SELECT 'commission_payouts', p.id::text,
             'O título a pagar antigo deste pagamento de comissão não veio para o razão (o motivo está na lista do financeiro antigo); o pagamento ficou só com o registro antigo. Lance a conta a pagar no Financeiro se ela ainda estiver em aberto.'
        FROM public.commission_payouts AS p
       WHERE p.tenant_id = scope.tenant_id AND p.company_id = scope.company_id AND p.fin_installment_id IS NULL
    )
    SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('resource', i.resource, 'id', i.id, 'code', 'aviso', 'reason', i.reason)
                                         ORDER BY i.resource, i.id), '[]'::jsonb),
           pg_catalog.jsonb_build_object(
             'salesDocumentsCleared', pg_catalog.count(*) FILTER (WHERE i.resource = 'sales_documents'),
             'salesContractsCleared', pg_catalog.count(*) FILTER (WHERE i.resource = 'sales_contracts'),
             'saleLinksWithoutInstallment', pg_catalog.count(*) FILTER (WHERE i.resource = 'sales_receivable_links'),
             'commissionPayoutsWithoutInstallment', pg_catalog.count(*) FILTER (WHERE i.resource = 'commission_payouts'))
      INTO v_items, v_counts
      FROM items AS i;

    INSERT INTO public.legacy_migration_reports AS report (tenant_id, company_id, migration, counts, not_migrated, not_migrated_count, warnings,
                                                          created_by, updated_by)
    VALUES (scope.tenant_id, scope.company_id, '20261203001900', v_counts, v_items, pg_catalog.jsonb_array_length(v_items), v_items, c_actor, c_actor)
    ON CONFLICT (tenant_id, company_id, migration) DO UPDATE
      SET counts = EXCLUDED.counts, not_migrated = EXCLUDED.not_migrated, not_migrated_count = EXCLUDED.not_migrated_count,
          warnings = EXCLUDED.warnings, updated_at = pg_catalog.now(), updated_by = EXCLUDED.updated_by;

    INSERT INTO public.audit_trail (tenant_id, company_id, actor_id, actor_kind, action, resource, record_id, summary, changes)
    VALUES (scope.tenant_id, scope.company_id, c_actor, 'system', 'finance.legacy.cut', 'fin_documents', NULL,
            pg_catalog.left(pg_catalog.format('Corte do financeiro antigo: %s documentos de venda e %s contratos com referência do financeiro em branco; %s vínculos de venda e %s pagamentos de comissão sem parcela no razão.',
              v_counts ->> 'salesDocumentsCleared', v_counts ->> 'salesContractsCleared',
              v_counts ->> 'saleLinksWithoutInstallment', v_counts ->> 'commissionPayoutsWithoutInstallment'), 500),
            pg_catalog.jsonb_build_object('after', v_counts, 'migration', '20261203001900'));
  END LOOP;
END
$f3c5_report$;

-- ------------------------------------------------------------------------------------------------
-- 6. Conferência final (falha fechada).
-- ------------------------------------------------------------------------------------------------
DO $f3c5_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_role text;
  v_name text;
  v_table pg_catalog.regclass;
  v_fk record;
BEGIN
  SET CONSTRAINTS public.trg_product_stock_ledger DEFERRED;

  -- Gatilhos ligados: o do corte, o da F2 e o de atividade.
  FOREACH v_name IN ARRAY ARRAY['trg_workspace_records_cut_legacy_finance', 'trg_workspace_records_moved_resources', 'trg_workspace_activity'] LOOP
    PERFORM 1 FROM pg_catalog.pg_trigger AS t
     WHERE t.tgrelid = 'public.workspace_records'::pg_catalog.regclass AND t.tgname = v_name AND t.tgenabled = 'O';
    IF NOT FOUND THEN
      RAISE EXCEPTION 'DZ23_F3_CORTE_FINANCEIRO_LEGADO_TRIGGER_MISSING:%', v_name;
    END IF;
  END LOOP;
  -- Os gatilhos de usuário da venda e do contrato voltaram ligados (a limpeza os desligou).
  PERFORM 1 FROM pg_catalog.pg_trigger AS t
   WHERE t.tgrelid IN ('public.sales_documents'::pg_catalog.regclass, 'public.sales_contracts'::pg_catalog.regclass)
     AND NOT t.tgisinternal AND t.tgenabled <> 'O';
  IF FOUND THEN
    RAISE EXCEPTION 'DZ23_F3_CORTE_FINANCEIRO_LEGADO_TRIGGER_OFF' USING DETAIL = 'sales_documents/sales_contracts';
  END IF;

  -- Função do gatilho: dono migrador, search_path fixo, sem SECURITY DEFINER, sem EXECUTE para PUBLIC nem
  -- para os papéis de execução.
  PERFORM 1 FROM pg_catalog.pg_proc AS p
   WHERE p.oid = 'dz23_private.f3_c5_refuse_legacy_finance()'::pg_catalog.regprocedure
     AND p.proowner = v_migrator AND NOT p.prosecdef
     AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)
     AND p.proacl IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'DZ23_F3_CORTE_FINANCEIRO_LEGADO_FUNCTION_UNSAFE:%', 'dz23_private.f3_c5_refuse_legacy_finance()';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_function_privilege(v_role, 'dz23_private.f3_c5_refuse_legacy_finance()', 'EXECUTE') THEN
      RAISE EXCEPTION 'DZ23_F3_CORTE_FINANCEIRO_LEGADO_FUNCTION_EXPOSED:%', v_role;
    END IF;
  END LOOP;

  -- Referências da venda e do contrato: uuid e as seis FKs compostas VALIDADAS para as tabelas novas.
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_attribute AS a
              WHERE a.attrelid IN ('public.sales_documents'::pg_catalog.regclass, 'public.sales_contracts'::pg_catalog.regclass)
                AND a.attname IN ('finance_category_id', 'cost_center_id', 'bank_account_id') AND NOT a.attisdropped
                AND a.atttypid <> 'uuid'::pg_catalog.regtype) THEN
    RAISE EXCEPTION 'DZ23_F3_CORTE_FINANCEIRO_LEGADO_COLUMN_TYPE' USING DETAIL = 'referências do financeiro da venda/contrato';
  END IF;
  FOR v_fk IN
    SELECT * FROM (VALUES
      ('public.sales_documents', 'sales_documents_finance_category_fkey', 'public.fin_categories', 'finance_category_id'),
      ('public.sales_documents', 'sales_documents_cost_center_fkey', 'public.fin_cost_centers', 'cost_center_id'),
      ('public.sales_documents', 'sales_documents_bank_account_fkey', 'public.fin_bank_accounts', 'bank_account_id'),
      ('public.sales_contracts', 'sales_contracts_finance_category_fkey', 'public.fin_categories', 'finance_category_id'),
      ('public.sales_contracts', 'sales_contracts_cost_center_fkey', 'public.fin_cost_centers', 'cost_center_id'),
      ('public.sales_contracts', 'sales_contracts_bank_account_fkey', 'public.fin_bank_accounts', 'bank_account_id')
    ) AS expected(source_table, name, target_table, field)
  LOOP
    PERFORM 1 FROM pg_catalog.pg_constraint AS c
     WHERE c.conrelid = v_fk.source_table::pg_catalog.regclass AND c.conname = v_fk.name AND c.contype = 'f' AND c.convalidated
       AND c.confrelid = v_fk.target_table::pg_catalog.regclass
       AND (SELECT pg_catalog.array_agg(a.attname ORDER BY k.ord) FROM pg_catalog.unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
              JOIN pg_catalog.pg_attribute AS a ON a.attrelid = c.conrelid AND a.attnum = k.attnum)
           = ARRAY['tenant_id', 'company_id', v_fk.field]::name[];
    IF NOT FOUND THEN
      RAISE EXCEPTION 'DZ23_F3_CORTE_FINANCEIRO_LEGADO_FK_MISSING:%', v_fk.name;
    END IF;
  END LOOP;

  -- Vínculo obrigatório com o razão (validado quando não há vínculo antigo sem parcela).
  FOREACH v_name IN ARRAY ARRAY['sales_receivable_links_fin_installment_required', 'commission_payouts_fin_installment_required'] LOOP
    PERFORM 1 FROM pg_catalog.pg_constraint AS c WHERE c.conname = v_name AND c.contype = 'c'
       AND c.conrelid IN ('public.sales_receivable_links'::pg_catalog.regclass, 'public.commission_payouts'::pg_catalog.regclass);
    IF NOT FOUND THEN
      RAISE EXCEPTION 'DZ23_F3_CORTE_FINANCEIRO_LEGADO_CONSTRAINT_MISSING:%', v_name;
    END IF;
  END LOOP;

  -- RLS continua forçado nas tabelas tocadas.
  FOREACH v_table IN ARRAY ARRAY['public.workspace_records', 'public.sales_documents', 'public.sales_contracts', 'public.sales_receivable_links',
    'public.commission_payouts', 'public.legacy_migration_reports', 'public.fin_categories', 'public.fin_cost_centers', 'public.fin_bank_accounts']::pg_catalog.regclass[] LOOP
    PERFORM 1 FROM pg_catalog.pg_class AS c WHERE c.oid = v_table AND c.relrowsecurity AND c.relforcerowsecurity;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'DZ23_F3_CORTE_FINANCEIRO_LEGADO_RLS_MISSING:%', v_table;
    END IF;
  END LOOP;

  -- Dono (proowner) de TODA função SECURITY DEFINER dos esquemas da aplicação: dz23_migrator (padrão FIX19).
  SELECT pg_catalog.format('%I.%I(%s)', n.nspname, p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid))
    INTO v_name
    FROM pg_catalog.pg_proc AS p
    JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
   WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')
     AND p.proowner IS DISTINCT FROM v_migrator
   LIMIT 1;
  IF v_name IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F3_CORTE_FINANCEIRO_LEGADO_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f3c5_check$;

SET LOCAL search_path TO DEFAULT;
